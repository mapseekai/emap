import { EventDispatcher } from '../events';
import { createEditHandlerFixture } from '../../../../test/utils/edit-handler-host';
import type { MapshaperLayer } from '../../../shared/types/mapshaper-types';
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mapshaper from 'mapshaper';
import { VertexEditHandler } from './vertex-edit';
import { getDefaultMapshaperAdapter } from '../../../integrations/mapshaper/adapter';
import { EMAP_THEME_COLORS } from '../../../shared/theme-colors';
import type { NormalizedPointerEvent } from '../handler';
import type { VertexContextMenuRequest } from './edit-handler-host';
import { AffineTransform } from '../../../domain/geo/transform';
import { EditHistory } from '../../../domain/edit/edit-history';
import { Selection } from '../../map/selection';

const originalFindNearestVertices = Reflect.get(
  mapshaper.internal as object,
  'findNearestVertices',
);
const originalSnapVerticesToPoint = Reflect.get(
  mapshaper.internal as object,
  'snapVerticesToPoint',
);
afterEach(() => {
  Reflect.set(mapshaper.internal as object, 'findNearestVertices', originalFindNearestVertices);
  Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', originalSnapVerticesToPoint);
});

type MockMap = {
  getCanvasContainer: () => { getBoundingClientRect: () => { left: number; top: number } };
  unproject: (px: number, py: number) => [number, number];
  setEditVertexState: (state: unknown) => void;
  render: () => void;
  fire: (type: string, payload: unknown) => void;
  getSource?: (id: string) =>
    | {
        refreshDisplayArcs?: () => void;
        markDisplayArcsDirty?: () => void;
        getDataset?: () => unknown;
      }
    | undefined;
};

function setPrivate(target: object, key: string, value: unknown): void {
  Reflect.set(target, key, value);
}

function callPrivate(target: object, key: string, ...args: unknown[]): unknown {
  const fn = Reflect.get(target, key);
  if (typeof fn !== 'function') {
    throw new Error(`Expected ${key} to be a function`);
  }
  return (fn as (...input: unknown[]) => unknown).apply(target, args);
}

function makeArcIter(points: Array<[number, number]>): {
  x: number;
  y: number;
  hasNext(): boolean;
} {
  let i = -1;
  return {
    get x() {
      return points[i]?.[0] ?? 0;
    },
    get y() {
      return points[i]?.[1] ?? 0;
    },
    hasNext() {
      i++;
      return i < points.length;
    },
  };
}

describe('VertexEditHandler', () => {
  it('updates an active hover style without moving the pointer or changing snapping', () => {
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      { xx: Float64Array.from([0, 100]), yy: Float64Array.from([0, 0]) },
    ]);
    const layer = { geometry_type: 'polyline', shapes: [[[0]]] } satisfies MapshaperLayer;
    const render = vi.fn();
    const setEditVertexState = vi.fn();
    const host = createEditHandlerFixture({
      queryFeatures: () => [{ id: 0, source: 's', layer: 'line', geometryType: 'polyline' }],
      getSource: () => ({ getArcs: () => arcs, getLayers: () => [layer] }),
      layers: { resolve: () => layer },
      project: (x, y) => [x, y],
      unproject: (x, y) => [x, y],
      setEditVertexState,
      render,
    });
    Reflect.set(mapshaper.internal as object, 'findNearestVertices', () => [0]);
    const handler = new VertexEditHandler(host, { snapThreshold: 4, hoverVertexRadius: 9 });
    handler.enable();
    handler.handlePointer({
      kind: 'move',
      point: { x: 0, y: 0 },
      button: 0,
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      originalEvent: new Event('mousemove'),
    });
    expect(setEditVertexState).toHaveBeenLastCalledWith(
      expect.objectContaining({ hoverVertex: [0, 0], hoverVertexRadius: 9 }),
    );
    render.mockClear();
    handler.setOptions({ hoverVertexColor: '#2563eb' });
    expect(render).toHaveBeenCalledOnce();
    expect(setEditVertexState).toHaveBeenLastCalledWith(
      expect.objectContaining({
        hoverVertex: [0, 0],
        hoverVertexRadius: 9,
        hoverVertexColor: '#2563eb',
      }),
    );
    expect(handler.getOptions().snapThreshold).toBe(4);

    expect(() => handler.setOptions({ hoverVertexRadius: Infinity })).toThrow(RangeError);
    expect(handler.getOptions().hoverVertexRadius).toBe(9);

    handler.setOptions({ hoverVertexRadius: null, hoverVertexColor: null });
    expect(setEditVertexState).toHaveBeenLastCalledWith(
      expect.objectContaining({ hoverVertexRadius: undefined, hoverVertexColor: undefined }),
    );
    handler.disable();
  });

  it('leaves render-only arc collections untouched when vertex access is unavailable', () => {
    const arcs = {
      size: () => 1,
      getArcIter: () =>
        makeArcIter([
          [0, 0],
          [1, 1],
        ]),
    };
    const layer = { geometry_type: 'polyline', shapes: [[[0]]] } satisfies MapshaperLayer;
    const setEditVertexState = vi.fn();
    const host = createEditHandlerFixture({
      queryFeatures: () => [{ id: 0, source: 's', layer: 'line', geometryType: 'polyline' }],
      getSource: () => ({ getArcs: () => arcs, getLayers: () => [layer] }),
      layers: { resolve: () => layer },
      setEditVertexState,
    });
    const handler = new VertexEditHandler(host);
    setPrivate(handler, '_enabled', true);
    expect(() =>
      handler.handlePointer({
        kind: 'move',
        point: { x: 0, y: 0 },
        button: 0,
        modifiers: { shift: false, ctrl: false, alt: false, meta: false },
        originalEvent: new Event('mousemove'),
      }),
    ).not.toThrow();
    expect(setEditVertexState).not.toHaveBeenCalled();
  });
  it.each([
    Int32Array,
    Uint32Array,
  ])('edits shared arc buffers using %s and ignores point-layer neighbors', (Indices) => {
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      {
        xx: Float64Array.from([0, 100]),
        yy: Float64Array.from([0, 0]),
      },
    ]);
    const data = arcs.getVertexData?.();
    if (!data) throw new Error('Expected native arc vertex storage');
    arcs.getVertexData = () => ({ ...data, nn: new Indices([2]), ii: new Indices([0]) });
    const polygon = {
      name: 'areas',
      geometry_type: 'polygon',
      shapes: [[[0]]],
    } satisfies MapshaperLayer;
    const points = {
      name: 'points',
      geometry_type: 'point',
      shapes: [[[0, 0]]],
    } satisfies MapshaperLayer;
    const setEditVertexState = vi.fn();
    const host = createEditHandlerFixture({
      queryFeatures: () => [{ id: 0, source: 's', layer: 'areas', geometryType: 'polygon' }],
      getSource: () => ({ getArcs: () => arcs, getLayers: () => [points, polygon] }),
      layers: { resolve: () => polygon },
      project: (x, y) => [x, y],
      unproject: (x, y) => [x, y],
      setEditVertexState,
    });
    Reflect.set(mapshaper.internal as object, 'findNearestVertices', () => [0]);
    const handler = new VertexEditHandler(host);
    setPrivate(handler, '_enabled', true);
    handler.handlePointer({
      kind: 'move',
      point: { x: 0, y: 0 },
      button: 0,
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      originalEvent: new Event('mousemove'),
    });
    expect(setEditVertexState).toHaveBeenCalledWith(
      expect.objectContaining({ shapes: polygon.shapes, neighborShapes: undefined }),
    );
  });
  const originalForEachSegmentInShape = Reflect.get(
    mapshaper.internal as object,
    'forEachSegmentInShape',
  );
  const originalFindClosestPointOnSeg = Reflect.get(
    mapshaper.internal as object,
    'findClosestPointOnSeg',
  );

  beforeEach(() => {
    Reflect.set(
      mapshaper.internal as object,
      'findNearestVertices',
      vi.fn(() => []),
    );
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', vi.fn());
  });

  afterEach(() => {
    Reflect.set(
      mapshaper.internal as object,
      'forEachSegmentInShape',
      originalForEachSegmentInShape,
    );
    Reflect.set(
      mapshaper.internal as object,
      'findClosestPointOnSeg',
      originalFindClosestPointOnSeg,
    );
  });

  it('uses the selection theme color for polygon fill by default', () => {
    const handler = new VertexEditHandler({} as any);

    expect(handler.getOptions().polygonFillColor).toBe(EMAP_THEME_COLORS.selection);
  });

  it('moves all shared vertices during drag', () => {
    const mapMock: MockMap = {
      getSource: () => undefined,
      getCanvasContainer: () => ({
        getBoundingClientRect: () => ({ left: 10, top: 20 }),
      }),
      unproject: () => [11, 22],
      setEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
    };

    const handler = new VertexEditHandler(mapMock as any);
    const snapSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);

    setPrivate(handler, '_map', mapMock);
    setPrivate(handler, '_hoverVertexIds', [4, 9, 11]);
    setPrivate(handler, '_hoveredFeature', {
      id: 2,
      source: 'src-a',
      layer: 'layer-a',
      shape: [[1]],
      arcs: {
        getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }),
        getVertex2: () => [0, 0],
      },
      geometryType: 'polyline',
    });

    callPrivate(handler, '_handleDrag', 90, 100);

    expect(snapSpy).toHaveBeenCalledWith([4, 9, 11], [11, 22], expect.any(Object));
    expect(mapMock.render).toHaveBeenCalled();
  });

  it('moves only the detached feature vertices after splitting a shared node', () => {
    const splitSharedNode = vi.fn(() => [8, 9]);
    const mapMock = {
      editSession: { splitSharedNode },
      layers: {
        resolve: () => ({ geometry_type: 'polyline' as const, shapes: [null, null, [[4, 2]]] }),
      },
      unproject: () => [3, 4] as [number, number],
      setEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    const snapSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
    const hoveredFeature = {
      id: 2,
      source: 'src-a',
      layer: 'layer-a',
      shape: [[1]],
      arcs: {},
      geometryType: 'polyline',
      allLayers: [],
    };
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_hoverVertexCoords', [0, 0]);
    setPrivate(handler, '_hoverVertexIds', [4, 9]);
    setPrivate(handler, '_hoverType', 'vertex');

    callPrivate(handler, '_splitHoveredNode', hoveredFeature, 4);
    callPrivate(handler, '_handleDrag', 30, 40);

    expect(splitSharedNode).toHaveBeenCalledWith({ source: 'src-a', layer: 'layer-a', id: 2 }, 4);
    expect(snapSpy).toHaveBeenCalledWith([8, 9], [3, 4], expect.any(Object));
  });

  it('keeps the detached feature active when shared-node hit order changes', () => {
    const detachedShape = [[4, 2]];
    const neighborShape = [[1, 2]];
    const layer = {
      geometry_type: 'polyline',
      shapes: [null, neighborShape, detachedShape],
    } satisfies MapshaperLayer;
    const arcs = {
      getVertexData: () => ({
        xx: new Float64Array(10),
        yy: new Float64Array(10),
        nn: new Int32Array([10]),
        ii: new Int32Array([0]),
      }),
    };
    const splitSharedNode = vi.fn(() => [8, 9]);
    const mapMock = {
      editSession: { splitSharedNode },
      layers: { resolve: () => layer },
      queryFeatures: vi.fn(() => [
        { id: 1, source: 'src-a', layer: 'layer-a', geometryType: 'polyline' },
        { id: 2, source: 'src-a', layer: 'layer-a', geometryType: 'polyline' },
      ]),
      getSource: () => ({
        getLayers: () => [layer],
        getArcs: () => arcs,
      }),
      unproject: (px: number, py: number) => [px / 10, py / 10] as [number, number],
      project: (x: number, y: number) => [x * 10, y * 10] as [number, number],
      setEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    const snapSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
    const hoveredFeature = {
      id: 2,
      source: 'src-a',
      layer: 'layer-a',
      shape: detachedShape,
      arcs,
      geometryType: 'polyline',
      allLayers: [layer],
    };
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_hoverVertexCoords', [0, 0]);
    setPrivate(handler, '_hoverVertexIds', [4, 9]);
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_findNearestVertices', function (this: object) {
      const feature = Reflect.get(this, '_hoveredFeature') as { id: number };
      setPrivate(this, '_hoverVertexCoords', [0, 0]);
      setPrivate(this, '_hoverVertexIds', feature.id === 2 ? [8, 9] : [4, 8, 9]);
      setPrivate(this, '_hoverType', 'vertex');
    });
    setPrivate(handler, '_findNeighborShapes', vi.fn());

    callPrivate(handler, '_splitHoveredNode', hoveredFeature, 4);
    callPrivate(handler, '_onMouseMove', 0, 0);
    callPrivate(handler, '_handleDrag', 30, 40);

    expect(Reflect.get(handler, '_hoveredFeature').id).toBe(2);
    expect(snapSpy).toHaveBeenCalledWith([8, 9], [3, 4], expect.any(Object));
  });

  it('keeps a detached node active when the immediate hit test is empty', () => {
    const detachedShape = [[4, 2]];
    const layer = {
      geometry_type: 'polyline',
      shapes: [null, null, detachedShape],
    } satisfies MapshaperLayer;
    const xx = new Float64Array(10);
    const yy = new Float64Array(10);
    const arcs = getDefaultMapshaperAdapter().createArcCollection([{ xx, yy }]);
    const splitSharedNode = vi.fn(() => [8, 9]);
    const mapMock = {
      editSession: { splitSharedNode },
      layers: { resolve: () => layer },
      queryFeatures: vi.fn(() => []),
      getSource: () => ({
        getLayers: () => [layer],
        getArcs: () => arcs,
      }),
      project: (x: number, y: number) => [x, y] as [number, number],
      setEditVertexState: vi.fn(),
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    const hoveredFeature = {
      id: 2,
      source: 'src-a',
      layer: 'layer-a',
      shape: detachedShape,
      arcs,
      geometryType: 'polyline',
      allLayers: [layer],
    };
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_hoverVertexCoords', [0, 0]);
    setPrivate(handler, '_hoverVertexIds', [4, 9]);
    setPrivate(handler, '_hoverType', 'vertex');

    callPrivate(handler, '_splitHoveredNode', hoveredFeature, 4);
    callPrivate(handler, '_onMouseMove', 0, 0);

    expect(Reflect.get(handler, '_hoveredFeature').id).toBe(2);
    expect(Reflect.get(handler, '_hoverVertexIds')).toEqual([8, 9]);
  });

  it('snaps dragged vertices to other feature vertices when drag snap is enabled', () => {
    const movingShape = [[0]];
    const targetShape = [[1]];
    const xx = new Float64Array([0, 0, 10, 20]);
    const yy = new Float64Array([0, 0, 0, 0]);
    const mapMock = {
      unproject: vi.fn((px: number, py: number) => [px, py] as [number, number]),
      project: vi.fn((x: number, y: number) => [x, y] as [number, number]),
      queryFeatures: vi.fn(() => [
        { id: 1, source: 'src-a', layer: 'roads', geometryType: 'polyline', properties: {} },
      ]),
      getSource: vi.fn(() => ({
        getLayers: () => [
          {
            name: 'roads',
            geometry_type: 'polyline',
            shapes: [movingShape, targetShape],
          } satisfies MapshaperLayer,
        ],
        getArcs: () =>
          Object.assign(getDefaultMapshaperAdapter().createArcCollection([{ xx, yy }]), {
            getSimpleShapeBbox: (_part: number[], bbox: number[]) => {
              bbox[0] = 0;
              bbox[1] = 0;
              bbox[2] = 20;
              bbox[3] = 0;
            },
          }),
      })),
      setEditVertexState: vi.fn(),
      render: vi.fn(),
    };
    const snapSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
    Reflect.set(
      mapshaper.internal as object,
      'forEachSegmentInShape',
      vi.fn((shape, _arcs, cb) => {
        expect(shape).toEqual(targetShape);
        cb(2, 3, xx, yy);
      }),
    );

    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock), {
      snapThreshold: 5,
      snapToEdge: false,
    });
    setPrivate(handler, '_hoverVertexIds', [0]);
    setPrivate(handler, '_hoveredFeature', {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: movingShape,
      arcs: { getVertex2: () => [0, 0] },
      geometryType: 'polyline',
      allLayers: [],
    });

    callPrivate(handler, '_handleDrag', 11, 0);

    expect(snapSpy).toHaveBeenCalledWith([0], [10, 0], expect.any(Object));
    expect(mapMock.queryFeatures).toHaveBeenCalledWith(
      [
        [6, -5],
        [16, 5],
      ],
      undefined,
    );
  });

  it('adopts all coincident vertex ids after completing a vertex snap', () => {
    const movingShape = [[0]];
    const findNearestSpy = vi.fn(() => [0, 2]);
    const snapSpy = vi.fn();
    const refreshDisplayArcs = vi.fn();
    const fireSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'findNearestVertices', findNearestSpy);
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
    const mapMock = {
      unproject: () => [10, 0] as [number, number],
      setEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: fireSpy,
      getSource: () => ({ refreshDisplayArcs }),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock), {
      snapToVertex: false,
      snapToEdge: false,
    });
    setPrivate(handler, '_dragging', true);
    setPrivate(handler, '_hoverVertexIds', [0]);
    setPrivate(handler, '_hoveredFeature', {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: movingShape,
      arcs: {},
      geometryType: 'polyline',
      allLayers: [],
    });

    callPrivate(handler, '_finishDrag', 10, 0);
    callPrivate(handler, '_handleDrag', 12, 0);

    expect(findNearestSpy).toHaveBeenCalledWith([10, 0], movingShape, expect.any(Object));
    expect(snapSpy).toHaveBeenLastCalledWith([0, 2], [10, 0], expect.any(Object));
    expect(fireSpy).toHaveBeenCalledWith(
      'vertex_moved',
      expect.objectContaining({ vertexIds: [0, 2] }),
    );
  });

  it('clears detached state when the node is snapped onto another feature vertex', () => {
    const movingShape = [[0]];
    const targetShape = [[1]];
    const xx = new Float64Array([0, -1, 10, 11]);
    const yy = new Float64Array([0, 0, 0, 0]);
    const arcs = {
      size: () => 2,
      getVertexData: () => ({
        xx,
        yy,
        nn: new Int32Array([2, 2]),
        ii: new Int32Array([0, 2]),
      }),
    };
    const layer = {
      geometry_type: 'polyline',
      shapes: [movingShape, targetShape],
    } satisfies MapshaperLayer;
    const source = {
      getArcs: () => arcs,
      getLayers: () => [layer],
      refreshDisplayArcs: vi.fn(),
    };
    Reflect.set(
      mapshaper.internal as object,
      'findNearestVertices',
      vi.fn(() => [0, 2]),
    );
    Reflect.set(
      mapshaper.internal as object,
      'snapVerticesToPoint',
      vi.fn((vertexIds: number[], to: [number, number]) => {
        for (const vertexId of vertexIds) {
          xx[vertexId] = to[0];
          yy[vertexId] = to[1];
        }
      }),
    );
    const mapMock = {
      unproject: () => [10, 0] as [number, number],
      getSource: () => source,
      layers: { resolve: () => layer },
      setEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock), {
      snapToVertex: false,
      snapToEdge: false,
    });
    setPrivate(handler, '_dragging', true);
    setPrivate(handler, '_hoverVertexCoords', [0, 0]);
    setPrivate(handler, '_hoverVertexIds', [0]);
    setPrivate(handler, '_hoveredFeature', {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: movingShape,
      arcs,
      geometryType: 'polyline',
      allLayers: [layer],
    });
    setPrivate(handler, '_detachedNode', {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      coords: [0, 0],
      vertexIds: [0],
    });

    callPrivate(handler, '_finishDrag', 10, 0);

    expect(Reflect.get(handler, '_hoverVertexIds')).toEqual([0, 2]);
    expect(Reflect.get(handler, '_detachedNode')).toBeNull();
  });

  it('limits drag snap scanning to spatial query hits', () => {
    const movingShape = [[0]];
    const farShape = [[1]];
    const targetShape = [[2]];
    const xx = new Float64Array([0, 0, 1000, 1010, 10, 20]);
    const yy = new Float64Array([0, 0, 1000, 1010, 0, 0]);
    const mapMock = {
      unproject: vi.fn((px: number, py: number) => [px, py] as [number, number]),
      project: vi.fn((x: number, y: number) => [x, y] as [number, number]),
      queryFeatures: vi.fn(() => [
        { id: 2, source: 'src-a', layer: 'roads', geometryType: 'polyline', properties: {} },
      ]),
      getSource: vi.fn(() => ({
        getLayers: () => [
          {
            name: 'roads',
            geometry_type: 'polyline',
            shapes: [movingShape, farShape, targetShape],
          } satisfies MapshaperLayer,
        ],
        getArcs: () =>
          Object.assign(getDefaultMapshaperAdapter().createArcCollection([{ xx, yy }]), {
            getSimpleShapeBbox: (part: number[], bbox: number[]) => {
              if (part === targetShape[0]) {
                bbox[0] = 10;
                bbox[1] = 0;
                bbox[2] = 20;
                bbox[3] = 0;
              } else {
                bbox[0] = 1000;
                bbox[1] = 1000;
                bbox[2] = 1010;
                bbox[3] = 1010;
              }
            },
          }),
      })),
      setEditVertexState: vi.fn(),
      render: vi.fn(),
    };
    const snapSpy = vi.fn();
    const segmentSpy = vi.fn((shape, _arcs, cb) => {
      expect(shape).toEqual(targetShape);
      cb(4, 5, xx, yy);
    });
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
    Reflect.set(mapshaper.internal as object, 'forEachSegmentInShape', segmentSpy);

    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock), {
      snapThreshold: 5,
      snapToEdge: false,
    });
    setPrivate(handler, '_hoverVertexIds', [0]);
    setPrivate(handler, '_hoveredFeature', {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: movingShape,
      arcs: { getVertex2: () => [0, 0] },
      geometryType: 'polyline',
      allLayers: [],
    });

    callPrivate(handler, '_handleDrag', 11, 0);

    expect(segmentSpy).toHaveBeenCalledTimes(1);
    expect(snapSpy).toHaveBeenCalledWith([0], [10, 0], expect.any(Object));
  });

  it('does not keep an unbounded seen-vertex set while drag snapping', () => {
    function measureScratchSet(count: number): number {
      const adapter = getDefaultMapshaperAdapter();
      const arcs = adapter.createArcCollection([
        { xx: Float64Array.of(0, 0), yy: Float64Array.of(0, 1) },
        {
          xx: Float64Array.from({ length: count }, (_, i) => 10 + i / (count - 1)),
          yy: new Float64Array(count),
        },
      ]);
      const layer = {
        name: 'roads',
        geometry_type: 'polyline',
        shapes: [[[0]], [[1]]],
      } satisfies MapshaperLayer;
      const host = createEditHandlerFixture({
        project: (x, y) => [x, y],
        unproject: (x, y) => [x, y],
        queryFeatures: () => [{ id: 1, source: 'src-a', layer: 'roads', geometryType: 'polyline' }],
        getSource: () => ({ getLayers: () => [layer], getArcs: () => arcs }),
      });
      const handler = new VertexEditHandler(host, {
        snapThreshold: 5,
        snapToEdge: false,
      });
      setPrivate(handler, '_hoverVertexIds', [0]);
      setPrivate(handler, '_hoveredFeature', {
        id: 0,
        source: 'src-a',
        layer: 'roads',
        shape: layer.shapes[0],
        arcs,
        geometryType: 'polyline',
        allLayers: [layer],
      });
      let segments = 0;
      const iterate = adapter.forEachSegmentInShape.bind(adapter);
      const scan = vi
        .spyOn(adapter, 'forEachSegmentInShape')
        .mockImplementation((shape, collection, visit) =>
          iterate(shape, collection, (...args) => {
            segments++;
            visit(...args);
          }),
        );
      const originalSetAdd = Set.prototype.add;
      let peak = 0;
      Set.prototype.add = function add(value: unknown) {
        originalSetAdd.call(this, value);
        peak = Math.max(peak, this.size);
        return this;
      };
      let snapped: unknown;
      try {
        snapped = callPrivate(handler, '_findDragSnapTarget', 11, 0);
      } finally {
        Set.prototype.add = originalSetAdd;
        scan.mockRestore();
      }
      expect(snapped).toEqual([11, 0]);
      expect(segments).toBe(count - 1);
      return peak;
    }
    const small = measureScratchSet(33);
    expect(measureScratchSet(8193)).toBeLessThanOrEqual(small + 8);
  });

  it('does not drag-snap when vertex and edge drag snapping are disabled', () => {
    const movingShape = [[0]];
    const targetShape = [[1]];
    const xx = new Float64Array([0, 0, 10, 20]);
    const yy = new Float64Array([0, 0, 0, 0]);
    const mapMock = {
      unproject: vi.fn((px: number, py: number) => [px, py] as [number, number]),
      project: vi.fn((x: number, y: number) => [x, y] as [number, number]),
      getSource: vi.fn(() => ({
        getLayers: () => [
          { name: 'roads', geometry_type: 'polyline', shapes: [movingShape, targetShape] },
        ],
        getArcs: () => ({ getVertex2: () => [0, 0] }),
      })),
      setEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
    };
    const snapSpy = vi.fn();
    Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapSpy);
    Reflect.set(
      mapshaper.internal as object,
      'forEachSegmentInShape',
      vi.fn((shape, _arcs, cb) => {
        if (shape === targetShape) cb(2, 3, xx, yy);
      }),
    );

    const handler = new VertexEditHandler(mapMock as any, {
      snapThreshold: 5,
      snapToVertex: false,
      snapToEdge: false,
    });
    setPrivate(handler, '_map', mapMock);
    setPrivate(handler, '_hoverVertexIds', [0]);
    setPrivate(handler, '_hoveredFeature', {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: movingShape,
      arcs: { getVertex2: () => [0, 0] },
      geometryType: 'polyline',
      allLayers: [],
    });

    callPrivate(handler, '_handleDrag', 11, 0);

    expect(snapSpy).toHaveBeenCalledWith([0], [11, 0], expect.any(Object));
    expect(mapMock.fire).toHaveBeenCalledWith('rendercacheclear', { sourceId: 'src-a' });
  });

  it('fires vertex_moved and avoids the full-bounds rebuild on finish drag', () => {
    const transformPoints = vi.fn();
    const fireSpy = vi.fn();
    const renderSpy = vi.fn();
    const refreshDisplayArcs = vi.fn();
    const markDisplayArcsDirty = vi.fn();

    const mapMock: MockMap = {
      getCanvasContainer: () => ({
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
      }),
      unproject: () => [123.45, 67.89],
      setEditVertexState: vi.fn(),
      render: renderSpy,
      fire: fireSpy,
      getSource: vi.fn(() => ({ refreshDisplayArcs, markDisplayArcsDirty })),
    };

    const handler = new VertexEditHandler(mapMock as any);
    setPrivate(handler, '_map', mapMock);
    setPrivate(handler, '_dragging', true);
    setPrivate(handler, '_hoverVertexIds', [8, 20]);
    setPrivate(handler, '_hoveredFeature', {
      id: 3,
      source: 'demo-source',
      layer: 'roads',
      shape: [[1]],
      arcs: {
        getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }),
        getVertex2: () => [0, 0],
        transformPoints,
      },
      geometryType: 'polyline',
    });

    callPrivate(handler, '_finishDrag', 1, 2);

    expect(transformPoints).not.toHaveBeenCalled();
    expect(refreshDisplayArcs).toHaveBeenCalledTimes(1);
    expect(markDisplayArcsDirty).not.toHaveBeenCalled();
    expect(fireSpy).toHaveBeenCalledWith(
      'vertex_moved',
      expect.objectContaining({
        id: 3,
        source: 'demo-source',
        layer: 'roads',
        vertexIndex: 8,
        vertexIds: [8, 20],
        coords: [123.45, 67.89],
      }),
    );
    expect(renderSpy).toHaveBeenCalled();
  });

  it('finishes a drag when synchronous history listeners clear hover after truncating redo', () => {
    const mapMock = {
      unproject: () => [12, 18] as [number, number],
      setEditVertexState: vi.fn(),
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
      fire: vi.fn(),
      getSource: () => ({ refreshDisplayArcs: vi.fn() }),
      pushCommand: vi.fn(() => callPrivate(handler, '_onHistoryChangeBound', { canRedo: false })),
    };
    const handler = new VertexEditHandler(mapMock as any, {
      snapToEdge: false,
      snapToVertex: false,
    });
    setPrivate(handler, '_historyCanRedo', true);
    setPrivate(handler, '_dragging', true);
    setPrivate(handler, '_dragFromCoords', [0, 0]);
    setPrivate(handler, '_hoverVertexIds', [8, 20]);
    setPrivate(handler, '_hoveredFeature', {
      id: 3,
      source: 'demo-source',
      layer: 'roads',
      shape: [[1]],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      geometryType: 'polyline',
    });
    expect(() => callPrivate(handler, '_finishDrag', 12, 18)).not.toThrow();
    expect(mapMock.pushCommand).toHaveBeenCalledOnce();
    expect(Reflect.get(handler, '_hoveredFeature')).toBeNull();
    expect(mapMock.fire).toHaveBeenCalledWith(
      'vertex_moved',
      expect.objectContaining({
        id: 3,
        source: 'demo-source',
        layer: 'roads',
        vertexIds: [8, 20],
        coords: [12, 18],
      }),
    );
  });

  it('enable() activates edit mode and isEnabled() returns true', () => {
    const setEditModeSpy = vi.fn();
    const onSpy = vi.fn();
    const mapMock = {
      setEditMode: setEditModeSpy,
      on: onSpy,
    };

    const handler = new VertexEditHandler(mapMock as any);
    handler.enable();

    expect(handler.isEnabled()).toBe(true);
    expect(setEditModeSpy).toHaveBeenCalledWith('vertex');
    expect(onSpy).toHaveBeenCalledWith('move', expect.any(Function));
    expect(handler.getCursor()).toBe('crosshair');
  });

  it('disable() deactivates edit mode, resets _dragging, and isEnabled() returns false', () => {
    const setEditModeSpy = vi.fn();
    const clearEditVertexState = vi.fn();
    const offSpy = vi.fn();
    const onSpy = vi.fn();
    const renderSpy = vi.fn();
    const mapMock = {
      setEditMode: setEditModeSpy,
      clearEditVertexState,
      on: onSpy,
      off: offSpy,
      render: renderSpy,
    };

    const handler = new VertexEditHandler(mapMock as any);
    handler.enable();
    setPrivate(handler, '_dragging', true);
    handler.disable();

    expect(handler.isEnabled()).toBe(false);
    expect(setEditModeSpy).toHaveBeenCalledWith('none');
    expect(clearEditVertexState).toHaveBeenCalled();
    expect(Reflect.get(handler, '_dragging')).toBe(false);
  });

  it('clears detached hover state when edit history changes', () => {
    const events = new EventDispatcher();
    const mapMock = {
      setEditMode: vi.fn(),
      on: events.on.bind(events),
      off: vi.fn(),
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    handler.enable();
    setPrivate(handler, '_hoveredFeature', { id: 0 });
    setPrivate(handler, '_hoverVertexCoords', [1, 2]);
    setPrivate(handler, '_hoverVertexIds', [8, 9]);
    setPrivate(handler, '_detachedNode', { id: 0 });

    events.fire('historychange', { canRedo: true });

    expect(Reflect.get(handler, '_hoveredFeature')).toBeNull();
    expect(Reflect.get(handler, '_hoverVertexIds')).toEqual([]);
    expect(Reflect.get(handler, '_detachedNode')).toBeNull();
    expect(mapMock.clearEditVertexState).toHaveBeenCalledTimes(1);
  });

  it('passes configured layers to hover hit-testing', () => {
    const queryFeatures = vi.fn(() => []);
    const mapMock = {
      queryFeatures,
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
    };

    const handler = new VertexEditHandler(mapMock as any);
    handler.setOptions({ layers: ['editable-roads'] });
    setPrivate(handler, '_enabled', true);

    handler.handlePointer({
      kind: 'move',
      point: { x: 12, y: 34 },
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      button: 0,
      originalEvent: { type: 'move' } as unknown as Event,
    });

    expect(queryFeatures).toHaveBeenCalledWith([12, 34], { layers: ['editable-roads'] });
  });

  it('skips topology vertex lookup when the pointer is not near a shape vertex', () => {
    const findNearestSpy = vi.fn(() => [0]);
    Reflect.set(mapshaper.internal as object, 'findNearestVertices', findNearestSpy);
    Reflect.set(mapshaper.internal as object, 'forEachSegmentInShape', vi.fn());
    const shape = [[0]];
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      {
        xx: Float64Array.from([0, 100]),
        yy: Float64Array.from([0, 0]),
      },
    ]);
    const mapMock = {
      queryFeatures: vi.fn(() => [
        { id: 0, source: 'src-a', layer: 'roads', geometryType: 'polyline', properties: {} },
      ]),
      getSource: vi.fn(() => ({
        getLayers: () => [
          { name: 'roads', geometry_type: 'polyline', shapes: [shape] } satisfies MapshaperLayer,
        ],
        getArcs: () => arcs,
      })),
      layers: {
        resolve: () =>
          ({ name: 'roads', geometry_type: 'polyline', shapes: [shape] }) satisfies MapshaperLayer,
      },
      unproject: vi.fn((px: number, py: number) => [px, py] as [number, number]),
      project: vi.fn((x: number, y: number) => [x, y] as [number, number]),
      setEditVertexState: vi.fn(),
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
    };

    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    setPrivate(handler, '_enabled', true);

    handler.handlePointer({
      kind: 'move',
      point: { x: 50, y: 50 },
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      button: 0,
      originalEvent: new Event('mousemove'),
    });

    expect(findNearestSpy).not.toHaveBeenCalled();
  });

  it('keeps topology vertex lookup when the pointer is near a shape vertex', () => {
    const findNearestSpy = vi.fn(() => [0]);
    Reflect.set(mapshaper.internal as object, 'findNearestVertices', findNearestSpy);
    Reflect.set(mapshaper.internal as object, 'forEachSegmentInShape', vi.fn());
    const shape = [[0]];
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      {
        xx: Float64Array.from([0, 100]),
        yy: Float64Array.from([0, 0]),
      },
    ]);
    const mapMock = {
      queryFeatures: vi.fn(() => [
        { id: 0, source: 'src-a', layer: 'roads', geometryType: 'polyline', properties: {} },
      ]),
      getSource: vi.fn(() => ({
        getLayers: () => [
          { name: 'roads', geometry_type: 'polyline', shapes: [shape] } satisfies MapshaperLayer,
        ],
        getArcs: () => arcs,
      })),
      layers: {
        resolve: () =>
          ({ name: 'roads', geometry_type: 'polyline', shapes: [shape] }) satisfies MapshaperLayer,
      },
      unproject: vi.fn((px: number, py: number) => [px, py] as [number, number]),
      project: vi.fn((x: number, y: number) => [x, y] as [number, number]),
      setEditVertexState: vi.fn(),
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
    };

    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    setPrivate(handler, '_enabled', true);

    handler.handlePointer({
      kind: 'move',
      point: { x: 3, y: 4 },
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      button: 0,
      originalEvent: new Event('mousemove'),
    });

    expect(findNearestSpy).toHaveBeenCalledTimes(1);
  });

  it('does not re-render when the hover signature is unchanged', () => {
    const findNearestSpy = vi.fn(() => [0]);
    Reflect.set(mapshaper.internal as object, 'findNearestVertices', findNearestSpy);
    Reflect.set(mapshaper.internal as object, 'forEachSegmentInShape', vi.fn());
    const shape = [[0]];
    const arcs = getDefaultMapshaperAdapter().createArcCollection([
      {
        xx: Float64Array.from([0, 100]),
        yy: Float64Array.from([0, 0]),
      },
    ]);
    const mapMock = {
      queryFeatures: vi.fn(() => [
        { id: 0, source: 'src-a', layer: 'roads', geometryType: 'polyline', properties: {} },
      ]),
      getSource: vi.fn(() => ({
        getLayers: () => [
          { name: 'roads', geometry_type: 'polyline', shapes: [shape] } satisfies MapshaperLayer,
        ],
        getArcs: () => arcs,
      })),
      layers: {
        resolve: () =>
          ({ name: 'roads', geometry_type: 'polyline', shapes: [shape] }) satisfies MapshaperLayer,
      },
      unproject: vi.fn((px: number, py: number) => [px, py] as [number, number]),
      project: vi.fn((x: number, y: number) => [x, y] as [number, number]),
      setEditVertexState: vi.fn(),
      clearEditVertexState: vi.fn(),
      render: vi.fn(),
    };

    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    setPrivate(handler, '_enabled', true);
    const event = {
      kind: 'move' as const,
      point: { x: 3, y: 4 },
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
      button: 0,
      originalEvent: new Event('mousemove'),
    };

    handler.handlePointer(event);
    handler.handlePointer(event);

    expect(mapMock.setEditVertexState).toHaveBeenCalledTimes(1);
    expect(mapMock.render).not.toHaveBeenCalled();
  });
});

describe('VertexEditHandler context menu requests', () => {
  function openMenu(handler: VertexEditHandler, fire: ReturnType<typeof vi.fn>) {
    callPrivate(
      handler,
      '_onContextMenu',
      new MouseEvent('contextmenu', { clientX: 10, clientY: 20 }),
    );
    const calls = fire.mock.calls.filter(([type]) => type === 'vertex_contextmenu');
    expect(calls.at(-1)?.[1]).toMatchObject({ clientX: 10, clientY: 20 });
    return calls.at(-1)![1] as VertexContextMenuRequest;
  }

  it('allows deleting a non-shared arc endpoint', () => {
    const fire = vi.fn();
    const handler = new VertexEditHandler(createEditHandlerFixture({ fire }));
    const deleteSpy = vi.fn();
    const hoveredFeature = { arcs: {} };
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_hoverVertexIds', [4]);
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_deleteHoveredVertex', deleteSpy);

    const request = openMenu(handler, fire);
    expect(request.deleteNode).toBeTypeOf('function');
    expect(request.splitNode).toBeUndefined();
    setPrivate(handler, '_hoverVertexIds', []);
    setPrivate(handler, '_hoveredFeature', null);
    request.deleteNode!();
    expect(deleteSpy).toHaveBeenCalledWith(hoveredFeature, [4]);
  });

  it('allows deleting a shared topology node and keeps split available', () => {
    const layer = {
      geometry_type: 'polyline',
      shapes: [[[0]], [[0]]],
    } satisfies MapshaperLayer;
    const arcs = {
      size: () => 1,
      getVertexData: () => ({
        xx: new Float64Array([0, 1]),
        yy: new Float64Array([0, 0]),
        nn: new Int32Array([2]),
        ii: new Int32Array([0]),
      }),
    };
    const source = {
      getArcs: () => arcs,
      getLayers: () => [layer],
    };
    const fire = vi.fn();
    const handler = new VertexEditHandler(
      createEditHandlerFixture({
        fire,
        getSource: () => source,
        layers: { resolve: () => layer },
      }),
    );
    const deleteSpy = vi.fn();
    const splitSpy = vi.fn();
    const hoveredFeature = {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: layer.shapes[0],
      arcs,
    };
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_hoverVertexCoords', [1, 0]);
    setPrivate(handler, '_hoverVertexIds', [1]);
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_deleteHoveredVertex', deleteSpy);
    setPrivate(handler, '_splitHoveredNode', splitSpy);

    const request = openMenu(handler, fire);
    expect(request.splitNode).toBeTypeOf('function');
    request.deleteNode!();
    expect(deleteSpy).toHaveBeenCalledWith(hoveredFeature, [1]);
    openMenu(handler, fire).splitNode!();
    expect(splitSpy).toHaveBeenCalledWith(hoveredFeature, 1, [1, 0]);
  });

  it('uses a vertex owned by the hovered feature when classifying and splitting', () => {
    const targetShape = [[1]];
    const layer = {
      geometry_type: 'polyline',
      shapes: [targetShape, [[0]]],
    } satisfies MapshaperLayer;
    const arcs = {
      size: () => 2,
      getVertexData: () => ({
        xx: new Float64Array([0, -1, 0, 1]),
        yy: new Float64Array([0, 0, 0, 0]),
        nn: new Int32Array([2, 2]),
        ii: new Int32Array([0, 2]),
      }),
    };
    const source = {
      getArcs: () => arcs,
      getLayers: () => [layer],
    };
    const fire = vi.fn();
    const handler = new VertexEditHandler(
      createEditHandlerFixture({
        fire,
        getSource: () => source,
        layers: { resolve: () => layer },
      }),
    );
    const splitSpy = vi.fn();
    const hoveredFeature = {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: targetShape,
      arcs,
      geometryType: 'polyline',
      allLayers: [layer],
    };
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_hoverVertexCoords', [0, 0]);
    setPrivate(handler, '_hoverVertexIds', [0, 2]);
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_splitHoveredNode', splitSpy);

    const request = openMenu(handler, fire);
    request.splitNode!();
    expect(splitSpy).toHaveBeenCalledWith(hoveredFeature, 2, [0, 0]);
  });

  it('restores the split node after pointer movement clears hover while the menu is open', () => {
    const shape = [[0]];
    const layer = {
      geometry_type: 'polyline',
      shapes: [shape, [[0]]],
    } satisfies MapshaperLayer;
    const arcs = {
      size: () => 1,
      getVertexData: () => ({
        xx: new Float64Array([0, 1]),
        yy: new Float64Array([0, 0]),
        nn: new Int32Array([2]),
        ii: new Int32Array([0]),
      }),
    };
    const source = {
      getArcs: () => arcs,
      getLayers: () => [layer],
    };
    const splitSharedNode = vi.fn(() => [1]);
    const fire = vi.fn();
    const mapMock = {
      fire,
      editSession: { splitSharedNode },
      getSource: () => source,
      layers: { resolve: () => layer },
      setEditVertexState: vi.fn(),
      render: vi.fn(),
    };
    const handler = new VertexEditHandler(createEditHandlerFixture(mapMock));
    const hoveredFeature = {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape,
      arcs,
      geometryType: 'polyline',
      allLayers: [layer],
    };
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_hoverVertexCoords', [1, 0]);
    setPrivate(handler, '_hoverVertexIds', [1]);
    setPrivate(handler, '_hoveredFeature', hoveredFeature);

    const request = openMenu(handler, fire);
    setPrivate(handler, '_hoveredFeature', null);
    setPrivate(handler, '_hoverVertexCoords', null);
    setPrivate(handler, '_hoverVertexIds', []);
    setPrivate(handler, '_hoverType', null);
    request.splitNode!();

    expect(splitSharedNode).toHaveBeenCalledWith({ source: 'src-a', layer: 'roads', id: 0 }, 1);
    expect(Reflect.get(handler, '_hoveredFeature')).toBe(hoveredFeature);
    expect(Reflect.get(handler, '_hoverVertexCoords')).toEqual([1, 0]);
    expect(Reflect.get(handler, '_hoverVertexIds')).toEqual([1]);
    expect(Reflect.get(handler, '_detachedNode')).toEqual({
      id: 0,
      source: 'src-a',
      layer: 'roads',
      coords: [1, 0],
      vertexIds: [1],
    });
  });

  it('does not classify repeated nodes inside one feature as shared', () => {
    const layer = {
      geometry_type: 'polyline',
      shapes: [[[0, 1]]],
    } satisfies MapshaperLayer;
    const arcs = {
      size: () => 2,
      getVertexData: () => ({
        xx: new Float64Array([0, 1, 1, 2]),
        yy: new Float64Array([0, 0, 0, 0]),
        nn: new Int32Array([2, 2]),
        ii: new Int32Array([0, 2]),
      }),
    };
    const source = {
      getArcs: () => arcs,
      getLayers: () => [layer],
    };
    const fire = vi.fn();
    const handler = new VertexEditHandler(
      createEditHandlerFixture({
        fire,
        getSource: () => source,
        layers: { resolve: () => layer },
      }),
    );
    const deleteSpy = vi.fn();
    const splitSpy = vi.fn();
    const hoveredFeature = {
      id: 0,
      source: 'src-a',
      layer: 'roads',
      shape: layer.shapes[0],
      arcs,
    };
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_hoverVertexIds', [1, 2]);
    setPrivate(handler, '_hoveredFeature', hoveredFeature);
    setPrivate(handler, '_deleteHoveredVertex', deleteSpy);
    setPrivate(handler, '_splitHoveredNode', splitSpy);

    const request = openMenu(handler, fire);
    expect(request.splitNode).toBeUndefined();
    request.deleteNode!();
    expect(deleteSpy).toHaveBeenCalledWith(hoveredFeature, [1, 2]);
    expect(splitSpy).not.toHaveBeenCalled();
  });

  it('discards a menu action after the source geometry changes', () => {
    const fire = vi.fn();
    const dataset = { editVersion: 0 };
    const arcs = {};
    const source = { getArcs: () => arcs, getDataset: () => dataset };
    const handler = new VertexEditHandler(
      createEditHandlerFixture({ fire, getSource: () => source }),
    );
    const deleteSpy = vi.fn();
    setPrivate(handler, '_hoverType', 'vertex');
    setPrivate(handler, '_hoverVertexIds', [4]);
    setPrivate(handler, '_hoveredFeature', { source: 'source', arcs });
    setPrivate(handler, '_deleteHoveredVertex', deleteSpy);

    const request = openMenu(handler, fire);
    dataset.editVersion++;
    request.deleteNode!();

    expect(deleteSpy).not.toHaveBeenCalled();
  });
});

describe('VertexEditHandler selection and drag', () => {
  describe('VertexEditHandler batch vertex selection', () => {
    function pointer(
      kind: NormalizedPointerEvent['kind'],
      x: number,
      y: number,
    ): NormalizedPointerEvent {
      return {
        kind,
        point: { x, y },
        modifiers: { shift: false, ctrl: false, alt: false, meta: false },
        button: 0,
        originalEvent: new Event(kind),
      };
    }

    it('publishes the rubber-band rectangle while selecting from empty space', () => {
      const setEditVertexState = vi.fn();
      const map = {
        setEditVertexState,
        render: vi.fn(),
      };
      const handler = new VertexEditHandler(createEditHandlerFixture(map));
      setPrivate(handler, '_enabled', true);

      expect(handler.handlePointer(pointer('down', 10, 20))).toBe('exclusive');
      expect(handler.handlePointer(pointer('move', 30, 50))).toBe('exclusive');
      expect(setEditVertexState).toHaveBeenLastCalledWith(
        expect.objectContaining({ band: { x0: 10, y0: 20, x1: 30, y1: 50 } }),
      );
    });
    it.each([
      'hovered',
      'selected',
    ])('remaps %s deletion selection and publishes after history', (mode) => {
      const arcs = getDefaultMapshaperAdapter().createArcCollection([
        { xx: Float64Array.of(0, 1), yy: Float64Array.of(0, 0), zz: null },
        { xx: Float64Array.of(3, 4), yy: Float64Array.of(0, 0), zz: null },
      ]);
      const layer = { geometry_type: 'polyline', shapes: [[[0]], [[1]]] } satisfies MapshaperLayer;
      const dataset = { arcs, layers: [layer], editVersion: 0, attributeVersion: 0 };
      const selection = new Selection();
      const refs = [
        { source: 's', layer: 'lines', id: 0 },
        { source: 's', layer: 'lines', id: 1 },
        { source: 'other', layer: 'points', id: 3 },
      ];
      selection.apply(refs, 'replace');
      const history = new EditHistory();
      const fire = vi.fn();
      const source = {
        getArcs: () => arcs,
        getLayers: () => [layer],
        getDataset: () => dataset,
      };
      const selectionChange = vi.fn();
      const host = createEditHandlerFixture({
        _selection: selection,
        _fireSelectionChange: selectionChange,
        layers: { resolve: () => layer },
        getSource: () => source,
        pushCommand: (command) => history.push(command),
      });
      host.getSource('s')!.on('data', (event: { reason: string }) => {
        expect(history.canUndo() || history.canRedo()).toBe(true);
        fire('data', { reason: event.reason });
      });
      const handler = new VertexEditHandler(host);
      const node = { source: 's', layer: 'lines', vertexIds: [1], coords: [1, 0] };
      if (mode === 'selected') {
        setPrivate(handler, '_selectedNodes', [node]);
      } else {
        setPrivate(handler, '_hoveredFeature', { ...node, arcs });
        setPrivate(handler, '_hoverVertexIds', node.vertexIds);
      }

      callPrivate(handler, '_onKeyDown', new KeyboardEvent('keydown', { key: 'Delete' }));

      expect(layer.shapes).toEqual([[[1]]]);
      expect(dataset.editVersion).toBe(2);
      expect(dataset.attributeVersion).toBe(1);
      expect(selection.getAll()).toEqual([refs[0], refs[2]]);
      expect(fire).toHaveBeenCalledExactlyOnceWith('data', { reason: 'edit' });
      expect(selectionChange).toHaveBeenCalledOnce();
      history.undo()?.publish?.();
      expect(selection.getAll()).toEqual(refs);
      expect(layer.shapes).toEqual([[[0]], [[1]]]);
      history.redo()?.publish?.();
      expect(selection.getAll()).toEqual([refs[0], refs[2]]);
      expect(fire).toHaveBeenCalledTimes(3);
    });

    it('leaves the map unchanged while Delete bubbles from a text input', () => {
      const getSource = vi.fn();
      const handler = new VertexEditHandler(createEditHandlerFixture({ getSource }));
      handler.enable();
      const input = document.createElement('input');
      document.body.append(input);
      setPrivate(handler, '_selectedNodes', [
        { source: 's', layer: 'lines', vertexIds: [1], coords: [1, 0] },
      ]);
      try {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
        expect(getSource).not.toHaveBeenCalled();
      } finally {
        handler.disable();
        input.remove();
      }
    });

    it('restores a successful source when deletion in the next source fails', () => {
      const sources = ['first', 'second'].map((id) => {
        const arcs = getDefaultMapshaperAdapter().createArcCollection([
          { xx: Float64Array.of(0, 1, 2), yy: Float64Array.of(0, 0, 0), zz: null },
        ]);
        const layer = { geometry_type: 'polyline', shapes: [[[0]]] } satisfies MapshaperLayer;
        const source = {
          getArcs: () => arcs,
          getLayers: () => [layer],
          getDataset: () => ({ arcs, layers: [layer] }),
          fire: vi.fn(),
        };
        return { id, arcs, source };
      });
      const failure = new Error('arc update failed');
      vi.spyOn(sources[1]!.arcs, 'updateVertexData').mockImplementationOnce(() => {
        throw failure;
      });
      const fire = vi.fn();
      const pushCommand = vi.fn();
      const handler = new VertexEditHandler(
        createEditHandlerFixture({
          getSource: (id) => sources.find((source) => source.id === id)?.source,
          pushCommand,
          fire,
        }),
      );
      setPrivate(
        handler,
        '_selectedNodes',
        sources.map(({ id }) => ({
          source: id,
          layer: 'lines',
          vertexIds: [1],
          coords: [1, 0],
        })),
      );

      callPrivate(handler, '_onKeyDown', new KeyboardEvent('keydown', { key: 'Delete' }));

      for (const { arcs, source } of sources) {
        expect(Array.from(arcs.getVertexData!().xx)).toEqual([0, 1, 2]);
        expect(source.fire).not.toHaveBeenCalled();
      }
      expect(pushCommand).not.toHaveBeenCalled();
      expect(fire).toHaveBeenCalledWith('error', { error: failure });
    });

    it('deletes two selected nodes in one source atomically and undo restores both', () => {
      let nn: Int32Array = Int32Array.from([3, 3]);
      let xx: Float64Array = Float64Array.from([0, 1, 2, 3, 4, 5]);
      let yy: Float64Array = Float64Array.from([0, 0, 0, 0, 0, 0]);
      let ii: Int32Array = Int32Array.from([0, 3]);
      const arcs = {
        size: () => nn.length,
        getVertexData: () => ({ nn, xx, yy, ii, zz: null }),
        updateVertexData: (nextNn: Int32Array, nextXx: Float64Array, nextYy: Float64Array) => {
          nn = nextNn;
          xx = nextXx;
          yy = nextYy;
          ii = Int32Array.from([0, nextNn[0]]);
        },
      };
      const layer = { geometry_type: 'polyline', shapes: [[[0]], [[1]]] } satisfies MapshaperLayer;
      const source = {
        getArcs: () => arcs,
        getLayers: () => [layer],
        getDataset: () => ({ arcs, layers: [layer], info: {}, editVersion: 0 }),
        refreshDisplayArcs: vi.fn(),
      };
      const pushed: Array<{ undo(): void }> = [];
      const map = {
        getSource: () => source,
        pushCommand: (command: { undo(): void }) => pushed.push(command),
        setEditVertexState: vi.fn(),
        clearEditVertexState: vi.fn(),
        render: vi.fn(),
        fire: vi.fn(),
      };
      const handler = new VertexEditHandler(createEditHandlerFixture(map));
      setPrivate(handler, '_selectedNodes', [
        { source: 'source', layer: 'layer', vertexIds: [1], coords: [1, 0] },
        { source: 'source', layer: 'layer', vertexIds: [4], coords: [4, 0] },
      ]);

      callPrivate(handler, '_onKeyDown', new KeyboardEvent('keydown', { key: 'Delete' }));

      expect(Array.from(xx)).toEqual([0, 2, 3, 5]);
      expect(pushed).toHaveLength(1);
      pushed[0].undo();
      expect(Array.from(xx)).toEqual([0, 1, 2, 3, 4, 5]);
    });
    it('deletes a shared endpoint and an interior node in one history entry and undo restores both', () => {
      const buildOffsets = (lengths: Int32Array): Int32Array => {
        const offsets = new Int32Array(lengths.length);
        let offset = 0;
        for (let arcId = 0; arcId < lengths.length; arcId++) {
          offsets[arcId] = offset;
          offset += lengths[arcId]!;
        }
        return offsets;
      };
      let nn: Int32Array = Int32Array.from([2, 2, 3]);
      let xx: Float64Array = Float64Array.from([0, 1, 1, 2, 10, 11, 12]);
      let yy: Float64Array = Float64Array.from([0, 0, 0, 0, 0, 0, 0]);
      let ii = buildOffsets(nn);
      const arcs = {
        size: () => nn.length,
        getVertexData: () => ({ nn, xx, yy, ii, zz: null }),
        updateVertexData: (nextNn: Int32Array, nextXx: Float64Array, nextYy: Float64Array) => {
          nn = nextNn;
          xx = nextXx;
          yy = nextYy;
          ii = buildOffsets(nextNn);
        },
      };
      const layer = {
        geometry_type: 'polyline',
        shapes: [[[0, 1]], [[~1, ~0]], [[2]]],
      } satisfies MapshaperLayer;
      const source = {
        getArcs: () => arcs,
        getLayers: () => [layer],
        getDataset: () => ({ arcs, layers: [layer], info: {}, editVersion: 0 }),
        refreshDisplayArcs: vi.fn(),
      };
      const pushed: Array<{ undo(): void }> = [];
      const map = {
        getSource: () => source,
        pushCommand: (command: { undo(): void }) => pushed.push(command),
        setEditVertexState: vi.fn(),
        clearEditVertexState: vi.fn(),
        render: vi.fn(),
        fire: vi.fn(),
      };
      const handler = new VertexEditHandler(createEditHandlerFixture(map));
      setPrivate(handler, '_selectedNodes', [
        { source: 'source', layer: 'layer', vertexIds: [1, 2], coords: [1, 0] },
        { source: 'source', layer: 'layer', vertexIds: [5], coords: [11, 0] },
      ]);

      callPrivate(handler, '_onKeyDown', new KeyboardEvent('keydown', { key: 'Delete' }));

      expect(Array.from(nn)).toEqual([1, 1, 2, 2]);
      expect(Array.from(xx)).toEqual([0, 2, 10, 12, 0, 2]);
      expect(layer.shapes).toEqual([[[0, 3, 1]], [[~1, ~3, ~0]], [[2]]]);
      expect(pushed).toHaveLength(1);
      pushed[0].undo();
      expect(Array.from(nn)).toEqual([2, 2, 3]);
      expect(Array.from(xx)).toEqual([0, 1, 1, 2, 10, 11, 12]);
      expect(layer.shapes).toEqual([[[0, 1]], [[~1, ~0]], [[2]]]);
    });
    it('selects enclosed nodes and adds to that set with Shift', () => {
      const arcs = {
        getVertex2: (id: number): [number, number] => (id === 0 ? [1, 1] : [5, 5]),
        getArcIter: (arcId: number) => makeArcIter(arcId === 0 ? [[1, 1]] : [[5, 5]]),
        getVertexData: () => ({
          xx: Float64Array.from([1, 5]),
          yy: Float64Array.from([1, 5]),
          nn: Int32Array.from([1, 1]),
          ii: Int32Array.from([0, 1]),
        }),
      };
      const layer = { geometry_type: 'polyline', shapes: [[[0]], [[1]]] } satisfies MapshaperLayer;
      const queryFeatures = vi.fn(() => [
        { id: 0, source: 'source', layer: 'layer', geometryType: 'polyline' },
      ]);
      const map = {
        queryFeatures,
        getSource: () => ({ getArcs: () => arcs }),
        layers: { resolve: () => layer },
        project: (x: number, y: number) => [x, y] as [number, number],
        setEditVertexState: vi.fn(),
        render: vi.fn(),
      };
      Reflect.set(
        mapshaper.internal as object,
        'findNearestVertices',
        vi.fn((coord: [number, number]) => (coord[0] === 1 ? [0] : [1])),
      );
      const handler = new VertexEditHandler(createEditHandlerFixture(map));
      setPrivate(handler, '_bandStart', { x: 0, y: 0 });
      setPrivate(handler, '_bandAdditive', false);
      callPrivate(handler, '_finishBand', 3, 3);
      expect(Reflect.get(handler, '_selectedNodes')).toEqual([
        { source: 'source', layer: 'layer', vertexIds: [0], coords: [1, 1] },
      ]);

      queryFeatures.mockReturnValue([
        { id: 1, source: 'source', layer: 'layer', geometryType: 'polyline' },
      ]);
      setPrivate(handler, '_bandStart', { x: 3, y: 3 });
      setPrivate(handler, '_bandAdditive', true);
      callPrivate(handler, '_finishBand', 7, 7);
      expect(Reflect.get(handler, '_selectedNodes')).toEqual([
        { source: 'source', layer: 'layer', vertexIds: [0], coords: [1, 1] },
        { source: 'source', layer: 'layer', vertexIds: [1], coords: [5, 5] },
      ]);
    });
    it('moves a selected shared node once and records one batch history entry', () => {
      const arcs = {};
      const source = { getArcs: () => arcs, refreshDisplayArcs: vi.fn(), getDataset: () => ({}) };
      const pushCommand = vi.fn();
      const map = {
        unproject: (x: number, y: number) => [x, y] as [number, number],
        getSource: () => source,
        pushCommand,
        setEditVertexState: vi.fn(),
        render: vi.fn(),
      };
      const snapVertices = vi.fn();
      Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', snapVertices);
      const handler = new VertexEditHandler(createEditHandlerFixture(map));
      setPrivate(handler, '_selectedNodes', [
        { source: 'source', layer: 'layer', vertexIds: [1, 4], coords: [1, 1] },
      ]);
      setPrivate(handler, '_batchDrag', { from: [1, 1], press: [1, 1], previewOffset: [0, 0] });
      setPrivate(handler, '_dragging', true);

      callPrivate(handler, '_handleDrag', 3, 4);
      callPrivate(handler, '_finishDrag', 3, 4);

      expect(snapVertices).toHaveBeenCalledTimes(1);
      expect(snapVertices).toHaveBeenCalledWith([1, 4], [3, 4], arcs);
      expect(pushCommand).toHaveBeenCalledOnce();
    });
    it('moves a shared feature edge node once across both feature references', () => {
      Reflect.set(mapshaper.internal as object, 'findNearestVertices', originalFindNearestVertices);
      Reflect.set(mapshaper.internal as object, 'snapVerticesToPoint', originalSnapVerticesToPoint);
      const adapter = getDefaultMapshaperAdapter();
      const arcs = adapter.createArcCollection([
        { xx: Float64Array.of(1, 0, 0, 1), yy: Float64Array.of(2, 2, 0, 0) },
        { xx: Float64Array.of(1, 1, 1), yy: Float64Array.of(0, 1, 2) },
        { xx: Float64Array.of(1, 2, 2, 1), yy: Float64Array.of(0, 0, 2, 2) },
      ]);
      const layer = {
        name: 'layer',
        geometry_type: 'polygon',
        shapes: [[[0, 1]], [[~1, 2]]],
      } satisfies MapshaperLayer;
      const source = {
        getArcs: () => arcs,
        getLayers: () => [layer],
        getDataset: () => ({ arcs, layers: [layer] }),
      };
      const transform = new AffineTransform(10, 10);
      const host = createEditHandlerFixture({
        project: (x, y) => transform.project(x, y),
        unproject: (x, y) => transform.unproject(x, y),
        getSource: () => source,
        layers: { resolve: () => layer },
        queryFeatures: () =>
          [0, 1].map((id) => ({
            source: 'source',
            layer: 'layer',
            id,
            geometryType: 'polygon' as const,
          })),
      });
      const handler = new VertexEditHandler(host);
      setPrivate(handler, '_bandStart', { x: 8, y: 8 });
      callPrivate(handler, '_finishBand', 12, 12);
      expect(Reflect.get(handler, '_selectedNodes')).toEqual([
        { source: 'source', layer: 'layer', vertexIds: [5], coords: [1, 1] },
      ]);
      const before = Array.from({ length: 11 }, (_, id) => arcs.getVertex2!(id));
      const snapVertices = vi.spyOn(adapter, 'snapVertices');
      try {
        setPrivate(handler, '_batchDrag', { from: [1, 1], press: [10, 10], previewOffset: [0, 0] });
        callPrivate(handler, '_handleDrag', 40, 20);
        expect(snapVertices).toHaveBeenCalledOnce();
        expect(snapVertices).toHaveBeenCalledWith([5], [4, 2], arcs);
        for (const [id, coords] of before.entries()) {
          expect(arcs.getVertex2!(id)).toEqual(id === 5 ? [4, 2] : coords);
        }
        for (const shape of layer.shapes) {
          const iter = arcs.getShapeIter!(shape[0]!);
          const coords: number[][] = [];
          while (iter.hasNext()) coords.push([iter.x, iter.y]);
          expect(coords).toContainEqual([4, 2]);
          expect(coords).not.toContainEqual([1, 1]);
        }
      } finally {
        snapVertices.mockRestore();
      }
    });
    it('clears the selected node set on Escape', () => {
      const map = {
        setEditVertexState: vi.fn(),
        render: vi.fn(),
        getSource: vi.fn(),
      };
      const handler = new VertexEditHandler(createEditHandlerFixture(map));
      setPrivate(handler, '_selectedNodes', [
        { source: 'source', layer: 'layer', vertexIds: [1], coords: [1, 0] },
      ]);

      callPrivate(handler, '_onKeyDown', new KeyboardEvent('keydown', { key: 'Escape' }));

      expect(Reflect.get(handler, '_selectedNodes')).toEqual([]);
      expect(map.render).toHaveBeenCalledOnce();
    });
  });
});
