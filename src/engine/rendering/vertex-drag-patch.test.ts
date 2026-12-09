import { expect, it } from 'vitest';
import { patchPadding } from './vertex-drag-patch';

it('does not use a regional repaint for unbounded or unsupported styles', () => {
  const fill = {
    id: 's',
    source: 's',
    type: 'fill',
    paint: { 'fill-opacity': 0.35, 'line-width': 4 },
  } as const;
  expect(patchPadding([fill], 1)).toBeGreaterThan(4);
  const translucent = { ...fill, paint: { 'line-color': 'rgba(255,0,0,.4)' } } as const;
  expect(patchPadding([translucent], 1, true)).toBeNull();
  expect(patchPadding([translucent], 1, false)).not.toBeNull();
  expect(
    patchPadding([{ ...fill, paint: { 'line-color': '#112233', 'fill-opacity': 0.3 } }], 1, true),
  ).not.toBeNull();
  expect(patchPadding([{ ...fill, label: {} as never }], 1)).toBeNull();
  expect(patchPadding([{ ...fill, paint: { 'line-dashstyle': 'dash' } }], 1)).toBeNull();
});
