import { test, expect } from '@playwright/test';

const route = '/mapseekai/emap/examples/geopackage-viewer/?parameters=open';

test('undefined CRS prompts for a source CRS and keeps the current data until confirmed', async ({ page }) => {
  await page.goto(route);
  await expect(page.locator('#layers')).toHaveText('4');
  const before = await page.evaluate(() => window.geopackageDemo.source.getLayers().map(layer => layer.name));
  await page.locator('#file-input').setInputFiles('packages/examples/public/fixtures/example-geopackage-undefined-crs.gpkg');
  await expect(page.locator('#crs-recovery')).toBeVisible();
  await expect(page.locator('#source-crs')).toHaveValue('');
  expect(await page.evaluate(() => window.geopackageDemo.source.getLayers().map(layer => layer.name))).toEqual(before);
  await page.locator('#source-crs').fill('EPSG:4326');
  await page.locator('#crs-continue').click();
  await expect(page.locator('#status')).toContainText('undefined-crs.gpkg · Web Worker · 完成');
  await expect(page.locator('#crs-recovery')).not.toBeVisible();
  await expect(page.locator('#features')).toHaveText('6');
  expect(await page.evaluate(() => window.geopackageDemo.source.getCRS()?.coordinateSystem)).toBe('EPSG:4326');
});

test('invalid CRS can be corrected or cancelled without replacing the current dataset', async ({ page }) => {
  await page.goto(route);
  await expect(page.locator('#layers')).toHaveText('4');
  await page.locator('#file-input').setInputFiles('packages/examples/public/fixtures/example-geopackage-undefined-crs.gpkg');
  await expect(page.locator('#crs-recovery')).toBeVisible();
  await page.locator('#source-crs').fill('invalid-crs');
  await page.locator('#crs-continue').click();
  await expect(page.locator('#source-crs')).toHaveAttribute('aria-invalid', 'true');
  expect(await page.evaluate(()=>geopackageDemo.source.getLayers().length)).toBe(4);
  await expect(page.locator('#cancel')).toBeEnabled();
  await expect(page.locator('#layers')).toHaveText('4');
  await page.locator('#cancel').click();
  await expect(page.locator('#crs-recovery')).not.toBeVisible();
  await expect(page.locator('#status')).toContainText('已取消');
  await expect(page.locator('#layers')).toHaveText('4');
  await page.locator('#sample').click();
  await expect(page.locator('#status')).toContainText('example-geopackage.gpkg · Web Worker · 完成');
});

test('GeoPackage worker imports all vector tables into one rendered source without external assets', async ({ page }) => {
  const errors = [];
  const wasmUrls = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => { if (request.url().includes('.wasm')) wasmUrls.push(request.url()); });
  await page.goto(route);
  await expect(page.locator('#datasets')).toHaveText('1');
  await expect(page.locator('#layers')).toHaveText('4');
  await expect(page.locator('#features')).toHaveText('6');
  await expect(page.locator('#status')).toContainText('Web Worker');
  const result = await page.evaluate(() => {
    const state = window.geopackageDemo;
    const dataset = state.dataset;
    const points = dataset.layers.find(layer => layer.name === 'places');
    return {
      names: dataset.layers.map(layer => layer.name),
      hasTypedArcs: dataset.arcs.xx instanceof Float64Array,
      crs: state.source.getCRS()?.coordinateSystem,
      id: points.data.getRecords().at(-1).fid,
      point: [points.shapes.xx.at(-1),points.shapes.yy.at(-1)],
      metadata: dataset.info.metadata.geopackage.tables.length,
      canvasCount: document.querySelectorAll('#map canvas').length,
      sourceSame: state.map.getSource(state.source.id).getLayers().every((layer,i)=>
        layer.name===dataset.layers[i].name &&
        layer.geometry_type===dataset.layers[i].geometry_type &&
        state.map.getLayers().some(display=>display.source===state.source.id&&display['source-layer']===layer.id)),
      error: state.error,
    };
  });
  expect(result.names).toEqual(['areas', 'empty_lines', 'places', 'roads']);
  expect(result.hasTypedArcs).toBe(true);
  expect(result.id).toBe('9223372036854775807');
  expect(result.point[0]).toBeCloseTo(116.3456789012345, 10);
  expect(result.point[1]).toBeCloseTo(39.9312345678901, 10);
  expect(result.metadata).toBe(4);
  expect(result.canvasCount).toBeGreaterThan(0);
  expect(result.sourceSame).toBe(true);
  expect(result.error).toBeNull();
  expect(wasmUrls.some(url => url === new URL('../sql-wasm.wasm', page.url()).href)).toBe(true);
  expect(wasmUrls.every(url => new URL(url).origin === new URL(page.url()).origin)).toBe(true);
  expect(errors).toEqual([]);
});

test('main-thread import matches worker output and repeated imports do not accumulate layers', async ({ page }) => {
  await page.goto(route);
  await expect(page.locator('#layers')).toHaveText('4');
  const before = await page.evaluate(() => window.geopackageDemo.dataset.layers.map(layer => ({ name: layer.name, shapes: layer.shapes, records: layer.data?.getRecords() })));
  await page.locator('#worker').uncheck();
  await page.locator('#sample').click();
  await expect(page.locator('#status')).toContainText('主线程 · 完成');
  const after = await page.evaluate(() => window.geopackageDemo.dataset.layers.map(layer => ({ name: layer.name, shapes: layer.shapes, records: layer.data?.getRecords() })));
  expect(after).toEqual(before);
  await expect(page.locator('#datasets')).toHaveText('1');
  await expect(page.locator('#layers')).toHaveText('4');
  await page.locator('#worker').check();
  await page.locator('#sample').click();
  await expect(page.locator('#status')).toContainText('Web Worker · 完成');
  await expect(page.locator('#layers')).toHaveText('4');
});

test('cancelling a worker import does not overwrite the previous dataset', async ({ page }) => {
  await page.goto(route);
  await expect(page.locator('#layers')).toHaveText('4');
  let pauseReached, releaseResponse, routeFinished;
  const paused = new Promise(resolve => { pauseReached = resolve; });
  const resume = new Promise(resolve => { releaseResponse = resolve; });
  const finished = new Promise(resolve => { routeFinished = resolve; });
  await page.route('**/sql-wasm.wasm', async route => {
    pauseReached();
    try { await resume; await route.continue(); }
    catch {   }
    finally { routeFinished(); }
  });
  const previous = await page.evaluate(() => window.geopackageDemo.dataset.layers.map(layer => ({ name: layer.name, shapes: layer.shapes, records: layer.data?.getRecords() })));
  try {
    await page.locator('#sample').click();
    await paused;
    await expect(page.locator('#cancel')).toBeEnabled();
    await page.locator('#cancel').click();
    await expect(page.locator('#status')).toContainText('已取消');
    releaseResponse();
    await finished;
    await expect(page.locator('#layers')).toHaveText('4');
    await expect(page.locator('#datasets')).toHaveText('1');
    await expect(page.locator('#status')).toContainText('已取消');
    const current = await page.evaluate(() => window.geopackageDemo.dataset.layers.map(layer => ({ name: layer.name, shapes: layer.shapes, records: layer.data?.getRecords() })));
    expect(current).toEqual(previous);
  } finally { releaseResponse(); }
});
