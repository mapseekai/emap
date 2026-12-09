import { expect, it } from 'vitest';
import { getDefaultMapshaperAdapter } from '../../integrations/mapshaper/adapter';
import { VertexDragRegion, patchPadding } from './vertex-drag-patch';

it('bounds both ends of every segment at a shared node, including the old position', () => {
  const arcs = getDefaultMapshaperAdapter().createArcCollection([
    { xx: Float64Array.of(-3, 0, 1, 2), yy: Float64Array.of(-2, 0, 3, 7) },
    { xx: Float64Array.of(0, -4), yy: Float64Array.of(0, 6) },
  ]);
  const region = new VertexDragRegion();
  region.include('draw', arcs, [1, 4], [2, -3]);
  expect(region.bounds).toMatchObject({ xmin: -4, ymin: -3, xmax: 2, ymax: 6 });
});

it('does not use a regional repaint for unbounded or unsupported styles', () => {
  const fill = {
    id: 's',
    source: 's',
    type: 'fill',
    paint: { 'fill-opacity': 0.35, 'line-width': 4 },
  } as const;
  expect(patchPadding([fill], 1)).toBeGreaterThan(4);
  expect(patchPadding([{ ...fill, label: {} as never }], 1)).toBeNull();
  expect(patchPadding([{ ...fill, paint: { 'line-dashstyle': 'dash' } }], 1)).toBeNull();
});
