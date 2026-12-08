import { describe, expect, it, vi } from 'vitest';
import { EditOverlayRenderer } from './edit-overlay-renderer';
import type { EditPainter, MeasurementOverlayState } from './painter';
import type { EditVertexState } from '../map/types';
import { EMAP_THEME_COLORS } from '../../shared/theme-colors';

function makePainter() {
  return {
    drawPaths: vi.fn(),
    drawArcs: vi.fn(),
    drawPoints: vi.fn(),
    drawPolygonFill: vi.fn(),
    drawRasterImage: vi.fn(),
    clear: vi.fn(),
    resize: vi.fn(),
    setTransform: vi.fn(),
    setPixelRatio: vi.fn(),
    drawVertexDots: vi.fn<EditPainter['drawVertexDots']>(),
    drawVertexBand: vi.fn(),
    drawDrawingOverlay: vi.fn(),
    drawMeasurementOverlay: vi.fn(),
  } satisfies EditPainter;
}

const measurementState: MeasurementOverlayState = {
  mode: 'area',
  vertices: [
    [0, 0],
    [1, 0],
    [0, 1],
  ],
  committedPath: [
    [0, 0],
    [1, 0],
    [0, 1],
  ],
  previewPath: null,
  fillPath: [
    [0, 0],
    [1, 0],
    [0, 1],
  ],
  segmentLabels: [],
  label: '12.4 km²',
  labelCoord: [0, 1],
  completed: true,
  drawColor: '#000',
};

const drawState = {
  vertices: [],
  cursorCoord: null,
  snapCoord: null,
  snapKind: null,
  geometryType: 'polygon' as const,
  drawColor: '#000',
};

const vertexBand = { x0: 10, y0: 20, x1: 30, y1: 40 };

describe('EditOverlayRenderer', () => {
  it('draws a band-only vertex selection with a custom painter that reads arc sizes', () => {
    const painter = makePainter();
    painter.drawVertexDots.mockImplementation((_shapes, arcs) => {
      arcs.size();
    });
    const renderer = new EditOverlayRenderer(painter);
    const state: EditVertexState = {
      shapes: [],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      hoverVertex: null,
      selectedVertices: [],
      band: vertexBand,
    };

    renderer.render('vertex', state, null, null);

    expect(painter.drawVertexBand).toHaveBeenCalledExactlyOnceWith(vertexBand);
    expect(painter.drawVertexDots).not.toHaveBeenCalled();
  });

  it.each<Partial<EditVertexState>>([
    { shapes: [[[0]]] },
    { hoverVertex: [1, 2] },
    { selectedVertices: [[3, 4]] },
  ])('draws vertex dots along with the band when the overlay includes %j', (overlay) => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);
    const arcs = { size: () => 1, getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) };
    const state: EditVertexState = {
      shapes: [],
      arcs,
      hoverVertex: null,
      band: vertexBand,
      ...overlay,
    };

    renderer.render('vertex', state, null, null);

    expect(painter.drawVertexDots).toHaveBeenCalledExactlyOnceWith(
      state.shapes,
      arcs,
      expect.objectContaining({
        hoverVertex: state.hoverVertex,
        selectedVertices: state.selectedVertices,
      }),
    );
    expect(painter.drawVertexBand).toHaveBeenCalledExactlyOnceWith(vertexBand);
  });

  it('renders vertex edit dots and hover affordances with the primary theme color', () => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);
    const arcFilter = vi.fn(() => true);
    const state: EditVertexState = {
      shapes: [[[0]]],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      hoverVertex: [1, 2],
      hoverType: 'interpolated',
    };

    renderer.render('vertex', state, null, null, arcFilter);

    expect(painter.drawVertexDots).toHaveBeenCalledWith(
      state.shapes,
      state.arcs,
      expect.objectContaining({
        dotColor: EMAP_THEME_COLORS.primary,
        arcFilter,
        hoverColor: EMAP_THEME_COLORS.primary,
        hoverType: 'interpolated',
      }),
    );
  });

  it.each([
    ['vertex', 8],
    ['interpolated', 6],
  ] as const)('keeps the %s hover radius at %s independently of selection', (hoverType, radius) => {
    const painter = makePainter();
    const state: EditVertexState = {
      shapes: [[[0]]],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      hoverVertex: [1, 2],
      hoverType,
      selectedVertices: [[3, 4]],
    };

    new EditOverlayRenderer(painter).render('vertex', state, null, null);

    expect(painter.drawVertexDots).toHaveBeenCalledWith(
      state.shapes,
      state.arcs,
      expect.objectContaining({ dotRadius: 3, hoverRadius: radius, selectedRadius: 6 }),
    );
  });

  it.each([
    ['vertex', 9, '#2563eb'],
    ['interpolated', 6, EMAP_THEME_COLORS.primary],
  ] as const)('applies custom style only to an existing vertex (%s)', (hoverType, radius, color) => {
    const painter = makePainter();
    const state: EditVertexState = {
      shapes: [[[0]]],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      hoverVertex: [1, 2],
      hoverType,
      hoverVertexRadius: 9,
      hoverVertexColor: '#2563eb',
      selectedVertices: [[3, 4]],
    };
    new EditOverlayRenderer(painter).render('vertex', state, null, null);
    expect(painter.drawVertexDots).toHaveBeenCalledWith(
      state.shapes,
      state.arcs,
      expect.objectContaining({
        dotRadius: 3,
        dotColor: EMAP_THEME_COLORS.primary,
        hoverRadius: radius,
        hoverColor: color,
        selectedRadius: 6,
        selectedColor: EMAP_THEME_COLORS.selection,
      }),
    );
  });

  it('uses the viewport arc filter for polygon fill in vertex edit mode', () => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);
    const arcFilter = vi.fn(() => true);
    const state: EditVertexState = {
      shapes: [[[0]]],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      hoverVertex: null,
      geometryType: 'polygon',
      polygonFill: 'rgba(76,175,80,0.2)',
    };

    renderer.render('vertex', state, null, null, arcFilter);

    expect(painter.drawPolygonFill).toHaveBeenCalledWith(
      state.shapes,
      state.arcs,
      state.polygonFill,
      arcFilter,
    );
  });

  it('keeps the default themed polygon fill translucent so shared edges remain visible', () => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);
    const arcFilter = vi.fn(() => true);
    const state: EditVertexState = {
      shapes: [[[0]]],
      arcs: { getArcIter: () => ({ x: 0, y: 0, hasNext: () => false }) },
      hoverVertex: null,
      geometryType: 'polygon',
      polygonFill: EMAP_THEME_COLORS.selection,
    };

    renderer.render('vertex', state, null, null, arcFilter);

    expect(painter.drawPolygonFill).toHaveBeenCalledWith(
      state.shapes,
      state.arcs,
      state.polygonFill,
      arcFilter,
      0.2,
    );
  });

  it('routes measurement state only while measure mode is active', () => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);

    const resolveText = vi.fn(() => null);
    renderer.render('measure', null, null, measurementState, undefined, resolveText);
    renderer.render('draw', null, null, measurementState);

    expect(painter.drawMeasurementOverlay).toHaveBeenCalledTimes(1);
    expect(painter.drawMeasurementOverlay).toHaveBeenCalledWith(measurementState, resolveText);
  });

  it('routes split sketches through the draw overlay', () => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);

    renderer.render('split', null, drawState, null);

    expect(painter.drawDrawingOverlay).toHaveBeenCalledWith(drawState);
  });
  it.each([
    'reshape',
    'auto-complete',
    'ring',
    'part',
  ] as const)('routes %s sketches through the draw overlay', (mode) => {
    const painter = makePainter();
    const renderer = new EditOverlayRenderer(painter);

    renderer.render(mode, null, drawState, null);

    expect(painter.drawDrawingOverlay).toHaveBeenCalledWith(drawState);
  });
});
