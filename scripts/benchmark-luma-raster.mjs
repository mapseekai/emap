import { measureCanvasRaster } from './benchmark-render-observations.mjs';
import { chromium } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import { stat, writeFile, mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
const argument = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const directory = argument('--data-dir', process.env.EMAP_BENCHMARK_DATA_DIR);
if (!directory)
  throw new Error('Pass --data-dir or EMAP_BENCHMARK_DATA_DIR with the authorized TIFF directory.');
const out = argument('--out', join(process.cwd(), 'test-results/raster-baseline'));
await mkdir(out, { recursive: true });
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const files = [
  {
    key: 'fus',
    path: join(
      directory,
      'SVN3-01_20250814_L2D0000203064_01_6112500050210001/SVN3-01_20250814_L2D0000203064_01_6112500050210001-FUS.tiff',
    ),
  },
  { key: 'gj', path: join(directory, 'GJ_COG_zip.tif') },
];
const port = Number(argument('--port', '4195')),
  origin = `http://127.0.0.1:${port}`,
  base = '/mapseekai/emap/examples/';
const trials = Number(argument('--trials', process.env.RASTER_TRIALS ?? '2')),
  frames = Number(argument('--frames', process.env.RASTER_FRAMES ?? '60'));
if (
  !Number.isInteger(trials) ||
  trials < 0 ||
  trials > 10 ||
  !Number.isInteger(frames) ||
  frames < 1 ||
  frames > 600 ||
  !Number.isInteger(port) ||
  port < 1024 ||
  port > 65535
)
  throw new Error('Invalid --trials, --frames or --port');
let server, browser;
const results = [];
const save = () =>
  writeFile(
    join(out, 'baseline.json'),
    JSON.stringify(
      { schemaVersion: 2, commit, trials, frames, measuredAt: new Date().toISOString(), results },
      null,
      2,
    ),
  );
async function newPage() {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(120000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return { context, page, errors };
}
async function dynamic(file, round) {
  const { context, page, errors } = await newPage();
  try {
    await page.goto(origin + base + 'geotiff-viewer/?renderer=canvas2d');
    await page.waitForFunction(() => {
      const s = window.geotiffDemo;
      if (s?.error) throw Error(s.error);
      if (!s || s.loading || !s.metadata) return false;
      const t = s.stats();
      return !t.activeReads && !t.queuedReads && !t.pendingFrames;
    });
    await page.locator('#remove').click();
    await page.waitForFunction(() => window.geotiffDemo.currentId === null);
    await page.locator('#file-input').setInputFiles(file.path);
    const data = await page.evaluate(measureCanvasRaster);
    const pixels = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#map canvas')).map((c) => {
        const ctx = c.getContext('2d');
        if (!ctx) return { width: c.width, height: c.height, kind: 'non-2d' };
        const p = ctx.getImageData(0, 0, c.width, c.height).data;
        let alpha = 0;
        for (let i = 3; i < p.length; i += 4) if (p[i]) alpha++;
        return { width: c.width, height: c.height, painted: alpha };
      }),
    );
    await page.screenshot({ path: join(out, `${file.key}-dynamic-${round}.png`) });
    await page.evaluate(() => window.geotiffDemo.map.dispose());
    const deadline = Date.now() + 5000;
    while (page.workers().length && Date.now() < deadline) await page.waitForTimeout(50);
    const workersAfter = page.workers().length;
    if (errors.length || workersAfter || !pixels.some((p) => p.painted > 1000))
      throw new Error(
        'Dynamic raster validation failed: ' + JSON.stringify({ errors, workersAfter, pixels }),
      );
    const result = {
      kind: 'canvas-dynamic',
      file: file.key,
      round,
      ...data,
      pixels,
      errors,
      workersAfter,
    };
    results.push(result);
    await save();
    console.log(
      'DYNAMIC_DONE',
      file.key,
      round,
      JSON.stringify(
        data.records.map((r) => ({
          name: r.name,
          ms: r.totalMs,
          first: r.firstTileMs,
          bytes: r.performance.fileReadBytes,
          level: r.planning?.layers?.map((l) => l.selectedLevel),
        })),
      ),
    );
  } finally {
    await context.close();
  }
}
async function fixed(file, gpu) {
  const { context, page, errors } = await newPage();
  try {
    await page.goto(origin + base + 'luma-benchmark/?renderer=' + gpu + '&pointLod=off');
    await page.waitForFunction(() => window.lumaBenchmark?.state === 'idle');
    await page.locator('#file-input').setInputFiles(file.path);
    const start = Date.now();
    await page.locator('#load-file').click();
    await page.waitForFunction(() => ['ready', 'error'].includes(window.lumaBenchmark.state));
    if ((await page.evaluate(() => window.lumaBenchmark.state)) === 'error')
      throw Error(await page.locator('#status').textContent());
    const loadMs = Date.now() - start,
      reports = [];
    for (const zoom of [1, 16]) {
      await page.evaluate((z) => window.lumaBenchmark.setView(z), zoom);
      const report = await page.evaluate((n) => window.lumaBenchmark.run(n), frames);
      if (!report) throw Error('Fixed raster benchmark did not complete');
      if (!report.scene.rasterMode) throw Error('Expected a fixed raster working set');
      const pixels = await page.evaluate(() => window.lumaBenchmark.capturePixels());
      if (pixels.backend !== (gpu === 'webgl2' ? 'webgl' : 'webgpu'))
        throw new Error('Fixed raster renderer mismatch');
      if (!Number.isFinite(pixels.paintedPixels) || pixels.paintedPixels < 1000)
        throw new Error('Empty GPU raster output: ' + file.key + ' ' + gpu);
      reports.push({ zoom, report, pixels });
    }
    const timing = await page.evaluate(() => window.lumaBenchmark.profileGpu(12));
    if (!timing) throw Error('Missing GPU timing capabilities');
    await page.screenshot({ path: join(out, `${file.key}-fixed-${gpu}.png`) });
    await page.evaluate(() => window.lumaBenchmark.dispose());
    const deadline = Date.now() + 5000;
    while (page.workers().length && Date.now() < deadline) await page.waitForTimeout(50);
    const disposed = await page.evaluate(() => window.lumaBenchmark.gpuStats);
    if (
      errors.length ||
      page.workers().length ||
      disposed.liveBufferBytes !== 0 ||
      disposed.liveTextureBytes !== 0
    )
      throw new Error('Fixed raster lifecycle validation failed');
    results.push({
      kind: 'fixed-texture',
      file: file.key,
      gpu,
      loadMs,
      reports,
      timing,
      errors,
      disposed,
      workersAfter: page.workers().length,
    });
    await save();
    console.log(
      'FIXED_DONE',
      file.key,
      gpu,
      loadMs,
      JSON.stringify(
        reports.map((r) => ({
          zoom: r.zoom,
          result: r.report.results,
          uploads: r.report.warmNavigation,
        })),
      ),
    );
  } finally {
    await context.close();
  }
}
try {
  const snapshots = [];
  for (const f of files) {
    const s = await stat(f.path);
    snapshots.push({ key: f.key, size: s.size, mtimeMs: s.mtimeMs });
  }
  await writeFile(join(out, 'files-before.json'), JSON.stringify(snapshots, null, 2));
  server = spawn(
    'pnpm',
    [
      '--filter',
      '@mapseekai/emap-examples',
      'exec',
      'vite',
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--strictPort',
    ],
    { cwd: process.cwd(), detached: true, stdio: 'ignore' },
  );
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw Error('Isolated preview failed');
    try {
      const r = await fetch(origin + base);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(200);
  }
  if (!ready) throw Error('Isolated preview timeout');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  for (const f of files) for (let r = 0; r < trials; r++) await dynamic(f, r);
  for (const f of files) for (const gpu of ['webgl2', 'webgpu']) await fixed(f, gpu);
  for (const [i, f] of files.entries()) {
    const s = await stat(f.path);
    if (s.size !== snapshots[i].size || s.mtimeMs !== snapshots[i].mtimeMs)
      throw Error('Source file changed: ' + f.key);
  }
  console.log('ALL_DONE', results.length);
} catch (error) {
  console.error(error);
  await save();
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server?.pid) {
    try {
      process.kill(-server.pid, 'SIGTERM');
    } catch {}
  }
}
