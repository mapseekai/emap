import { expect, test } from '@playwright/test';

test('same-name point and line layers can be queried independently', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/mapseekai/emap/examples/feature-attributes/?renderer=canvas2d');
  await expect(page.locator('#status')).toHaveText('当前: task-6-polygons.geojson');

  const data = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { label: 'expected point' },
        geometry: { type: 'Point', coordinates: [0, 0] },
      },
      {
        type: 'Feature',
        properties: { label: 'expected line' },
        geometry: { type: 'LineString', coordinates: [[-1, -1], [1, 1]] },
      },
    ],
  };
  await page.locator('#file-input').setInputFiles({
    name: 'mixed.geojson',
    mimeType: 'application/geo+json',
    buffer: Buffer.from(JSON.stringify(data)),
  });
  await expect(page.locator('#status')).toHaveText('当前: mixed.geojson');

  const layers = page.locator('#layer-select');
  const viewport = await page.locator('#map canvas').first().boundingBox();
  expect(viewport).not.toBeNull();
  for (const [geometry, record] of [['point', 'expected point'], ['polyline', 'expected line']]) {
    await layers.selectOption({ label: `mixed (${geometry})` });
    await page.mouse.click(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await expect(page.locator('#attributes')).toHaveText(`命中 1 个要素\n\n{\n  "label": "${record}"\n}`);
  }
  expect(errors).toEqual([]);
});
