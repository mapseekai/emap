import { startDisplay, closeDisplay } from './fixtures/native-scene.mjs';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { glyphFixtureOptions, installGlyphFixtures } from './fixtures/glyphs.mjs';

async function renderedPixels(page, selector = '#map') {
  const screenshot = await page.locator(selector).screenshot({
    style:
      '.emap-example-workbench,[aria-label="实时性能监控"],#map :not(canvas){visibility:hidden!important}#map canvas{visibility:visible!important}',
  });
  return page.evaluate(
    async (png) => {
      const result = { text: 0, fill: 0, blue: 0, magentaText: 0 };
      const image = await createImageBitmap(new Blob([new Uint8Array(png)], { type: 'image/png' }));
      const copy = document.createElement('canvas');
      copy.width = image.width;
      copy.height = image.height;
      const context = copy.getContext('2d');
      context.drawImage(image, 0, 0);
      image.close();
      const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i],
          g = pixels[i + 1],
          b = pixels[i + 2],
          a = pixels[i + 3];
        // The floating panel also contains dark pixels. Only the #243447 labels have this tint.
        if (a > 100 && g > r + 3 && b > g + 4) result.text++;
        if (a > 50 && g > r + 10 && g > b + 5) result.fill++;
        if (a > 150 && r < 80 && g < 150 && b > 180) result.blue++;
        // The same labels turn magenta after editing, even along the white halo.
        if (a >= 32 && r > b && r - g >= 20 && b - g >= 10) result.magentaText++;
      }
      return result;
    },
    [...screenshot],
  );
}

for (const [route, title, prefix] of [
  ['labels', '文字注记', 'label'],
  ['point-icons', '点图标', 'icon'],
]) {
  for (const renderer of ['canvas2d', 'webgl2', 'webgpu'])
    test(`${renderer} ${route}: loads data and applies symbol settings`, async ({ page }, info) => {
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const glyphRequests = prefix === 'label' ? await installGlyphFixtures(page) : [];
      if (prefix === 'label') {
        const fixture = JSON.parse(
          readFileSync(
            new URL(
              '../../packages/examples/public/fixtures/symbol-labels.geojson',
              import.meta.url,
            ),
            'utf8',
          ),
        );
        // Match the pinned CJK ranges while retaining the example's geometry and English names.
        for (const { properties } of fixture.features) {
          properties.name = properties.name.replace(/^\p{Script=Han}+/u, '上海');
        }
        await page.route('**/fixtures/symbol-labels.geojson', (route) =>
          route.fulfill({ json: fixture }),
        );
      }
      await page.goto(`/mapseekai/emap/examples/${route}/?parameters=open&renderer=${renderer}`);
      await expect(page).toHaveTitle(new RegExp(title));
      await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready');
      await expect(page.locator('body')).toHaveClass(/emap-example-with-floating-header/);
      await expect(page.locator('.emap-example-workbench')).toBeVisible();
      await expect(page.locator('#map canvas').first()).toBeVisible();
      await expect(page.locator(`#${prefix}-enabled`)).toBeChecked();
      await expect(page.locator(`#${prefix}-owner option`)).toHaveCount(prefix === 'label' ? 3 : 1);
      if (prefix === 'label') {
        await expect(page.locator('#label-collision')).toBeChecked();
        await expect(page.locator('#label-offset-x')).toHaveValue('0');
        await expect(page.locator('#label-offset-y')).toHaveValue('0');
        await expect.poll(async () => (await renderedPixels(page)).fill).toBeGreaterThan(1000);
        await expect.poll(async () => (await renderedPixels(page)).text).toBeGreaterThan(20);
        expect(glyphRequests).toEqual(
          expect.arrayContaining(
            ['0-255', '19968-20223', '27904-28159'].map((range) => ({
              fontstack: 'Noto Sans Regular',
              range,
              status: 200,
            })),
          ),
        );
      } else await expect.poll(async () => (await renderedPixels(page)).blue).toBeGreaterThan(500);
      await page.screenshot({ path: info.outputPath(`${route}-${renderer}.png`) });

      await page.locator(`#${prefix}-size`).fill(prefix === 'label' ? '22' : '2');
      await page.locator(`#${prefix}-size`).dispatchEvent('change');
      if (prefix === 'label') {
        const before = (await renderedPixels(page)).magentaText;
        await page.locator('#label-color').evaluate((input) => {
          input.value = '#dd1177';
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await expect
          .poll(async () => (await renderedPixels(page)).magentaText)
          .toBeGreaterThan(before + 20);
      }
      await page.locator(`#${prefix}-show-symbol`).click();
      await expect
        .poll(async () => {
          const symbol = JSON.parse(await page.locator(`#${prefix}-symbol-json`).textContent());
          return symbol.layout[`${prefix === 'label' ? 'text' : 'icon'}-size`];
        })
        .toBe(prefix === 'label' ? 22 : 2);

      await page.locator('#file-input').setInputFiles({
        name: 'uploaded.geojson',
        mimeType: 'application/geo+json',
        buffer: Buffer.from(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: { name: 'Uploaded POI' },
                geometry: { type: 'Point', coordinates: [0, 0] },
              },
            ],
          }),
        ),
      });
      await expect(page.locator('#status')).toHaveAttribute('data-state', 'ready');
      await expect(page.locator('#status')).toContainText('uploaded.geojson');
      await expect(page.locator(`#${prefix}-owner option`)).toHaveCount(1);
      await expect(page.locator(`#${prefix}-enabled`)).toBeChecked();
      await page.locator('#file-input').setInputFiles({
        name: 'invalid.geojson',
        mimeType: 'application/geo+json',
        buffer: Buffer.from('invalid'),
      });
      await expect(page.locator('#status')).toHaveAttribute('data-state', 'error');
      await expect(page.locator(`#${prefix}-owner option`)).toHaveCount(1);
      await expect(page.locator(`#${prefix}-enabled`)).toBeChecked();
      expect(errors).toEqual([]);
    });
}

for (const renderer of ['canvas2d', 'webgl2', 'webgpu'])
  test(
    renderer + ' labels: public pixels and hit membership follow collision priority and scale',
    async ({ page }, info) => {
      await startDisplay(page, renderer);
      await page.evaluate(async () => {
        const { map, feature, add, frame } = nativeScene;
        const points = Array.from({ length: 99 }, (_, i) =>
          feature('Point', [((i % 11) - 5) * 0.65, (Math.floor(i / 11) - 4) * 0.55], {
            title: 'Town' + i,
          }),
        );
        await add(
          'stations',
          'circle',
          points,
          { 'circle-radius': 2, 'circle-color': '#2277cc' },
          { label: { field: 'title', fontSize: 18, color: '#dd1177', padding: 3 } },
        );
        await frame();
        window.symbolZoomSnapshot = async () => {
          const pixels = await nativeScene.pixels(),
            canvas = nativeScene.container.querySelector('canvas[data-renderer]');
          const ratio = canvas.width / 800;
          const clusters = [];
          let ink = 0;
          for (let y = 0; y < canvas.height; y++) {
            let start;
            for (let x = 0; x < canvas.width; x++) {
              const at = 4 * (y * canvas.width + x);
              if (
                pixels[at] > pixels[at + 1] + 30 &&
                pixels[at + 2] > pixels[at + 1] + 10 &&
                pixels[at + 3] > 32
              ) {
                ink++;
                start ??= x;
              }
            }
            if (start !== undefined) {
              const last = clusters.at(-1);
              if (last && last.end + 1 === y) last.end = y;
              else clusters.push({ first: y, end: y });
            }
          }
          return {
            ink,
            rows: clusters.map((r) => (r.end - r.first + 1) / ratio),
            camera: map.getCamera(),
            hit: map.queryFeatures(map.project(0, 0)).some((h) => h.layer.layerId === 'stations'),
          };
        };
      });
      await expect
        .poll(() => page.evaluate(async () => (await symbolZoomSnapshot()).ink))
        .toBeGreaterThan(100);
      const before = await page.evaluate(() => symbolZoomSnapshot());
      expect(before.rows.length).toBeGreaterThan(4);
      expect(before.hit).toBe(true);
      await page.mouse.move(400, 300);
      await page.mouse.wheel(0, 1200);
      await expect
        .poll(() => page.evaluate(() => nativeScene.map.getCamera().scale))
        .toBeLessThan(before.camera.scale / 3);
      const after = await page.evaluate(() => symbolZoomSnapshot());
      expect(after.ink).toBeGreaterThan(20);
      expect(after.ink).toBeLessThan(before.ink);
      expect(after.hit).toBe(true);
      expect(Math.max(...after.rows)).toBeGreaterThan(8);
      await page.evaluate((origin) => nativeScene.map.jumpTo(origin), before.camera);
      await expect
        .poll(() => page.evaluate(async () => (await symbolZoomSnapshot()).ink))
        .toBe(before.ink);
      await info.attach('label-coverage', {
        body: JSON.stringify({ before, after }),
        contentType: 'application/json',
      });
      await closeDisplay(page);
    },
  );

test('benchmark links to standalone styling examples', async ({ page }) => {
  await page.goto('/mapseekai/emap/examples/luma-benchmark/?parameters=open');
  const labels = page.locator('a.example-nav-link[href="/mapseekai/emap/examples/labels/"]');
  const styles = page.locator('.example-nav-group').filter({ has: labels });
  await styles.locator('summary').click();
  await expect(labels).toBeVisible();
  await expect(styles.locator('a[href="/mapseekai/emap/examples/point-icons/"]')).toBeVisible();
  await expect(page.locator('#label-settings, #icon-settings')).toHaveCount(0);
  await labels.click();
  await expect(page).toHaveURL(/\/examples\/labels\/$/);
});

test('catalog exposes both examples in the styling category', async ({ page }) => {
  await page.goto('/mapseekai/emap/examples/');
  await page.locator('.catalog-category-button[data-category="style"]').click();
  await expect(
    page.locator('a.example-card[href="/mapseekai/emap/examples/labels/"]'),
  ).toBeVisible();
  await expect(
    page.locator('a.example-card[href="/mapseekai/emap/examples/point-icons/"]'),
  ).toBeVisible();
});
