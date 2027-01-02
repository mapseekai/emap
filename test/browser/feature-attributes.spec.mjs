import { expect, test } from '@playwright/test';

test('overlapping point and line layers in one file can be queried independently', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/mapseekai/emap/examples/feature-attributes/?renderer=canvas2d');
  await expect(page.locator('#status')).toHaveText('task-6-polygons.geojson');

  // Check the first instant the example advertises readiness, before automation can yield a frame.
  await page.evaluate(() => {
    const status = document.querySelector('#status');
    const observer = new MutationObserver(() => {
      if (status.textContent !== 'mixed.geojson') return;
      observer.disconnect();
      const select = document.querySelector('#layer-select');
      select.value = [...select.options].find((option) => option.label === 'mixed-point (point)').value;
      const canvas = document.querySelector('#map canvas[data-renderer]');
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent('click', {
        bubbles: true,
        clientX: rect.x + rect.width / 2,
        clientY: rect.y + rect.height / 2,
      }));
      window.firstPointHit = document.querySelector('#attributes').textContent;
    });
    observer.observe(status, { childList: true });
  });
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
  await expect(page.locator('#status')).toHaveText('mixed.geojson');

  expect(await page.evaluate(() => window.firstPointHit)).toContain('expected point');

  const layers = page.locator('#layer-select');
  const viewport = await page.locator('#map canvas').first().boundingBox();
  expect(viewport).not.toBeNull();
  for (const [geometry, record] of [['point', 'expected point'], ['polyline', 'expected line']]) {
    await layers.selectOption({ label: `mixed-${geometry} (${geometry})` });
    await page.mouse.click(viewport.x + viewport.width / 2, viewport.y + viewport.height / 2);
    await expect(page.locator('#attributes')).toHaveText(`命中 1 个要素\n\n{\n  "label": "${record}"\n}`);
  }
  await page.locator('#file-input').setInputFiles({
    name:'broken.geojson',
    mimeType:'application/geo+json',
    buffer:Buffer.from('{"type":"FeatureCollection","features":['),
  });
  await expect(page.locator('#status')).toHaveText('处理文件出错');
  await layers.selectOption({label:'mixed-point (point)'});
  await page.mouse.click(viewport.x + viewport.width/2, viewport.y + viewport.height/2);
  await expect(page.locator('#attributes')).toContainText('expected point');
  expect(errors).toEqual([]);
});
