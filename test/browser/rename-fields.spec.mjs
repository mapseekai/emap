import { expect, test } from '@playwright/test';

test('worker field renames preserve sparse attributes and sibling layers through undo and redo', async ({ page }) => {
  await page.goto('/mapseekai/emap/examples/rename-fields/?renderer=canvas2d');
  await page.waitForFunction(() => !!window.emap?.Emap);
  const result = await page.evaluate(async () => {
    const { Emap, TopologySource, getDefaultMapshaperAdapter } = window.emap;
    const container = document.body.appendChild(document.createElement('div'));
    const routes = [];
    const map = await Emap.create({
      container, preset: 'editor', renderer: 'canvas2d', useWorker: true,
      workerUrl: new URL('../emap-worker.js', location.href).href,
      workerRouting: ({ cmd, heads, defaultDecision }) => {
        routes.push({ cmd, heads });
        return defaultDecision;
      },
    });
    try {
      const completed = [];
      map.on('workerjobend', event => completed.push(event.ok));
      const layer = (id, rows) => ({
        id, name: id + '-points', geometry_type: 'point',
        shapes: rows.map((_, i) => [[i, 0]]),
        data: getDefaultMapshaperAdapter().createDataTable(rows),
      });
      const source = new TopologySource('data');
      const values = new Array(2);
      values[1] = undefined;
      const metadata = { optional: undefined, values, date: new Date(0), delta: -0 };
      await source.replaceDataset({
        layers: [
          layer('first', [{ A: 1 }, { A: 2, later: 3, metadata }]),
          layer('other', [{ B: 4 }, { extra: 5 }]),
        ],
        info: { crs_string: 'EPSG:4326' },
      });
      await map.addSource('data', source);
      const states = [];
      const capture = () => states.push(source.getLayers().map(layer => ({
        id: layer.id,
        entries: layer.data.getRecords().map(row => Object.entries(row).map(([name, value]) =>
          name === 'metadata' ? [name, {
            undefinedProperty: Object.hasOwn(value, 'optional') && value.optional === undefined,
            hole: !Object.hasOwn(value.values, 0),
            undefinedSlot: Object.hasOwn(value.values, 1) && value.values[1] === undefined,
            epochDate: value.date instanceof Date && value.date.getTime() === 0,
            negativeZero: Object.is(value.delta, -0),
          }] : [name, value])),
      })));
      capture();
      const renamed = await map.ops.renameFields({
        source: 'data', target: source.getLayers()[0].id, mapping: { A: 'B' },
      });
      capture();
      const undone = map.undo();
      capture();
      const redone = map.redo();
      capture();
      return { states, renamed: renamed.ok, undone, redone, completed, routes };
    } finally {
      await map.dispose();
      container.remove();
    }
  });
  const metadata = ['metadata', { undefinedProperty: true, hole: true, undefinedSlot: true, epochDate: true, negativeZero: true }];
  const [first, other] = result.states[0].map((layer) => layer.id);
  const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;
  expect(first).toMatch(uuid);
  expect(other).toMatch(uuid);
  expect(first).not.toBe(other);
  const before = { id: first, entries: [[['A', 1]], [['A', 2], ['later', 3], metadata]] };
  const after = { id: first, entries: [[['B', 1]], [['B', 2], ['later', 3], metadata]] };
  const sibling = { id: other, entries: [[['B', 4]], [['extra', 5]]] };
  expect(result).toEqual({
    states: [[before, sibling], [after, sibling], [before, sibling], [after, sibling]],
    renamed: true, undone: true, redone: true, completed: [true],
    routes: [{ cmd: '-target -rename-fields', heads: ['target', 'rename-fields'] }],
  });
});
