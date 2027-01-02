import { expect, it } from 'vitest';
import { Catalog } from '../workspace/catalog';
import { SourceController } from '../workspace/sources';
import { AccessPolicy } from '../workspace/access';
import { LayerStack } from './layers';
it('keeps presentation isolated, selecting a stable layer once, and deleting only the display', async () => {
  const access = new AccessPolicy();
  const caller = access.attach({ readOnly: false, editing: true });
  const catalog = new Catalog();
  const sources = new SourceController(catalog, access).bind(caller);
  await sources.addSource('stops', {
    type: 'vector',
    data: { type: 'Point', coordinates: [1, 1] },
  });
  const stack = new LayerStack(catalog, caller, 'map');
  const second = new LayerStack(catalog, caller, 'reader');
  const style = {
    type: 'circle' as const,
    id: 'dots',
    source: 'stops',
    paint: { 'circle-radius': 8 },
  };
  stack.add(style);
  second.add(style);
  style.paint['circle-radius'] = 2;
  expect(stack.get('dots')).toMatchObject({
    'source-layer': sources.getSource('stops')?.getLayers()[0].id,
    paint: { 'circle-radius': 8 },
  });
  stack.add({ ...style, id: 'small' });
  stack.move('small', 'dots');
  expect(stack.list().map((l) => l.id)).toEqual(['small', 'dots']);
  expect(() => stack.add({ type: 'fill', id: 'bad', source: 'stops' })).toThrow();
  expect(() =>
    stack.add({ ...style, id: 'bad', dataset: 'not allowed' } as typeof style),
  ).toThrow();
  expect(() => stack.move('small', 'missing')).toThrow();
  stack.remove('dots');
  expect(second.get('dots')).toBeDefined();
  expect(sources.hasSource('stops')).toBe(true);
});
