import { expect, test } from '@playwright/test';
import { allRenderers, startDisplay, closeDisplay } from './fixtures/native-scene.mjs';

for (const renderer of allRenderers) {
  test(`${renderer}: drawing, cancel, selection and history preserve native positions and row identities`, async ({
    page,
  }) => {
    await startDisplay(page, renderer, { editor: true });
    const before = await page.evaluate(async () => {
      const { add, map, feature, frame } = nativeScene;
      const ref = await add(
        'roads',
        'line',
        [
          feature(
            'LineString',
            [
              [-3, 0],
              [0, 1],
              [3, 0],
            ],
            { name: 'existing' },
          ),
        ],
        { 'line-color': '#458ad1', 'line-width': 5 },
      );
      map.editing.setTarget(ref, { name: 'new' });
      map.tools.activate('draw');
      nativeScene.rows = () =>
        map.features
          .page(ref, { geometry: true })
          .items.map((item) => ({
            id: item.feature.featureId,
            geometry: item.geometry,
            attributes: item.properties,
          }));
      await frame();
      return nativeScene.rows();
    });
    await page.mouse.click(100, 300);
    await page.mouse.click(200, 400);
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => nativeScene.rows())).toEqual(before);
    await page.mouse.click(100, 300);
    await page.mouse.click(200, 400);
    await page.mouse.click(400, 500);
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => nativeScene.rows().length)).toBe(2);
    const committed = await page.evaluate(async () => {
      const { map, frame, rows } = nativeScene;
      await frame();
      const hit = map.queryFeatures(map.project(-2, -1), 2)[0];
      map.selection.set([hit.feature]);
      return { items: rows(), selected: map.selection.getAll() };
    });
    expect(committed.items[1].attributes.name).toBe('new');
    // Inverting the screen Y axis can produce IEEE -0 at the origin.
    const positions = committed.items[1].geometry.coordinates.map((xy) => xy.map((n) => n === 0 ? 0 : n));
    expect(positions).toEqual([
      [-3, 0],
      [-2, -1],
      [0, -2],
    ]);
    expect(committed.selected[0].featureId).toBe(committed.items[1].id);
    expect(await page.evaluate(() => nativeScene.map.undoAsync())).toBe(true);
    expect(await page.evaluate(() => nativeScene.rows())).toEqual(before);
    expect(await page.evaluate(() => nativeScene.map.redoAsync())).toBe(true);
    expect(await page.evaluate(() => nativeScene.rows())).toEqual(committed.items);
    await closeDisplay(page);
  });
  for (const clockwise of [false, true])
    test(`${renderer}: ${clockwise ? 'CW' : 'CCW'} shell, hole and island support full-detail edits independently of display LOD`, async ({
      page,
    }) => {
      await startDisplay(page, renderer, { editor: true });
      const result = await page.evaluate(async (clockwise) => {
        const { map, add, feature, sample, frame } = nativeScene;
        const polygon = [
          [-3, -2],
          [3, -2],
          [3, 2],
          [-3, 2],
          [-3, -2],
        ];
        const ref = await add(
          'zones',
          'fill',
          [
            feature('Polygon', [clockwise ? polygon.reverse() : polygon], {
              owner: 'municipality',
            }),
          ],
          { 'fill-color': '#3366dd', 'line-width': 0 },
        );
        map.editing.setTarget(ref);
        const id = map.features.ids(ref).items[0];
        const refId = { ...ref, featureId: id };
        const get = () => map.features.get(refId, { geometry: true });
        const original = get();
        const ring = [
          [-1, -1],
          [-1, 1],
          [1, 1],
          [1, -1],
          [-1, -1],
        ];
        await map.editing.advanced({ target: ref, type: 'addRing', ring });
        const hole = await sample([
          [0, 0],
          [2, 0],
        ]);
        const after = get();
        const inside = map.queryFeatures(map.project(0, 0), 0);
        await map.editing.advanced({ target: ref, type: 'fillRing', point: [0, 0] });
        const filled = await sample([[0, 0]]);
        await map.undoAsync();
        await frame();
        const undo = await sample([[0, 0]]);
        await map.editing.advanced({ target: ref, type: 'deleteRing', point: [0, 0] });
        const removed = await sample([[0, 0]]);
        await map.undoAsync();
        await map.undoAsync();
        await frame();
        const restored = get();
        return { original, after, inside, restored, removed, hole, undo, filled };
      }, clockwise);
      expect(result.hole[0][3]).toBe(0);
      expect(result.hole[1][2]).toBeGreaterThan(180);
      expect(result.inside).toEqual([]);
      expect(result.after.geometry.coordinates).toHaveLength(2);
      expect(result.filled[0][3]).toBeGreaterThan(220);
      expect(result.undo[0][3]).toBe(0);
      expect(result.removed[0][2]).toBeGreaterThan(180);
      expect(result.restored.geometry).toEqual(result.original.geometry);
      expect(result.restored.properties).toEqual(result.original.properties);
      await closeDisplay(page);
    });
  test(`${renderer}: actual split and reshape mutations restore feature identities through undo and redo`, async ({
    page,
  }) => {
    await startDisplay(page, renderer, { editor: true });
    const result = await page.evaluate(async () => {
      const { map, feature, add, sample, frame } = nativeScene;
      const area = await add(
        'area',
        'fill',
        [
          feature(
            'Polygon',
            [
              [
                [-3, -2],
                [3, -2],
                [3, 0],
                [-3, 0],
                [-3, -2],
              ],
            ],
            { kind: 'area' },
          ),
        ],
        { 'fill-color': '#2244cc', 'line-width': 0 },
      );
      const line = await add(
        'road',
        'line',
        [
          feature(
            'LineString',
            [
              [-3, 1],
              [0, 1],
              [3, 1],
            ],
            { kind: 'road' },
          ),
        ],
        { 'line-color': '#cc3344', 'line-width': 5 },
      );
      const read = (target) =>
        map.features
          .page(target, { geometry: true })
          .items.map((i) => [i.feature.featureId, i.properties, i.geometry]);
      const initial = [read(area), read(line)];
      const ids = map.features.ids(area).items;
      await map.editing.advanced({
        type: 'splitSelected',
        target: area,
        featureIds: ids,
        cutter: {
          type: 'polyline',
          coordinates: [
            [0, -2.5],
            [0, 0.5],
          ],
        },
      });
      await frame();
      const pick = [-1, 1].map((x) => map.queryFeatures(map.project(x, -1))[0].feature);
      map.selection.set(pick);
      const split = read(area);
      await map.editing.advanced({
        type: 'reshapeSelected',
        target: line,
        featureIds: map.features.ids(line).items,
        line: [
          [-2, 0.7],
          [-1, 2],
          [1, 2],
          [2, 0.7],
        ],
      });
      const changed = await sample([
        [0, 1],
        [0, 2],
      ]);
      const moved = read(line);
      await map.undoAsync();
      await map.undoAsync();
      const undone = [read(area), read(line)];
      await map.redoAsync();
      await map.redoAsync();
      const redone = [read(area), read(line)];
      return { initial, split, moved, changed, undone, redone, pick };
    });
    expect(result.pick[0]).not.toEqual(result.pick[1]);
    expect(result.split).toHaveLength(2);
    expect(result.split.every((r) => r[1].kind === 'area')).toBe(true);
    expect(result.moved[0][2]).not.toEqual(result.initial[1][0][2]);
    expect(result.moved[0][0]).toEqual(result.initial[1][0][0]);
    expect(result.changed[0][3]).toBe(0);
    expect(result.changed[1][0]).toBeGreaterThan(150);
    expect(result.undone).toEqual(result.initial);
    expect(result.redone).toEqual([result.split, result.moved]);
    await closeDisplay(page);
  });
}
