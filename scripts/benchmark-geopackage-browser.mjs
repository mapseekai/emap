import { chromium } from '@playwright/test';
import { writeFile, appendFile, mkdir, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { createReadStream } from 'node:fs';
import { installRenderObservations, measureInteraction } from './benchmark-render-observations.mjs';
import { createHash } from 'node:crypto';
const exec = promisify(execFile),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
if (process.argv.includes('--help')) {
  console.log(
    'Usage: node scripts/benchmark-geopackage-browser.mjs --file <local.gpkg> [--renderer webgl2|webgpu|canvas2d] [--cycles 3] [--warm-frames 0..64] [--gpu-frames 0..64] [--output <directory>] [--base-url http://127.0.0.1:4187/mapseekai/emap/examples/]\nRequires local Chrome, Python 3 (read-only SQLite validation), and ps. Keeps default importer, topology, styles, LOD and memory limits. Does not serve or upload the file.',
  );
  process.exit(0);
}
const input = arg('--file');
if (!input) throw new Error('--file is required');
const file = resolve(input),
  backend = arg('--renderer', 'webgl2'),
  cycles = Number(arg('--cycles', '3')),
  warmFrames = Number(arg('--warm-frames', '0')),
  gpuFrames = Number(arg('--gpu-frames', '0'));
if (
  !['webgl2', 'webgpu', 'canvas2d'].includes(backend) ||
  !Number.isInteger(cycles) ||
  cycles < 0 ||
  cycles > 10
)
  throw new Error('Invalid renderer or cycles (0..10)');
if (!Number.isInteger(warmFrames) || warmFrames < 0 || warmFrames > 64)
  throw new Error('Invalid --warm-frames (0..64)');
if (!Number.isInteger(gpuFrames) || gpuFrames < 0 || gpuFrames > 64)
  throw new Error('Invalid --gpu-frames (0..64)');
const base = new URL(arg('--base-url', 'http://127.0.0.1:4187/mapseekai/emap/examples/'));
if (
  !['http:', 'https:'].includes(base.protocol) ||
  !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) ||
  !base.pathname.endsWith('/')
)
  throw new Error('Use a loopback examples URL ending in /');
const inputStat = await stat(file);
if (!inputStat.isFile() || !file.toLowerCase().endsWith('.gpkg'))
  throw new Error('Expected a local GeoPackage file');
const hashFile = async () => {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
};
const scan = String.raw`import sqlite3,pathlib,json,sys
p=pathlib.Path(sys.argv[1]);db=sqlite3.connect(p.as_uri()+'?mode=ro&immutable=1',uri=True)
db.execute('PRAGMA query_only=ON');db.execute('PRAGMA cache_size=-8192');tables=[]
for name,kind in db.execute('SELECT table_name,geometry_type_name FROM gpkg_geometry_columns ORDER BY table_name').fetchall():
 q='"'+name.replace('"','""')+'"';n=db.execute('SELECT COUNT(*) FROM '+q).fetchone()[0];tables.append({'table':name,'type':kind,'features':n})
db.close();print(json.dumps({'path':str(p),'bytes':p.stat().st_size,'tables':tables,'features':sum(t['features'] for t in tables)}))`;
const metadata = JSON.parse(
  (await exec('python3', ['-c', scan, file], { maxBuffer: 1024 * 1024 })).stdout,
);
metadata.sha256 = await hashFile();
const tag = new Date().toISOString().replaceAll(':', '-'),
  out = resolve(arg('--output', 'test-results/geopackage-browser/' + tag + '-' + backend));
await mkdir(out, { recursive: true });
await writeFile(out + '/input.json', JSON.stringify(metadata, null, 2));
await writeFile(out + '/trace.jsonl', '');
const started = Date.now(),
  result = {
    backend,
    tag,
    file,
    warmFrames,
    gpuFrames,
    started: new Date().toISOString(),
    errors: [],
    events: [],
    peakRss: 0,
    interactionTiming:
      'Elapsed from input dispatch through three quiet frames and the completion probe. Pan includes the paced pointer path.',
  };
const log = async (type, data = {}) => {
  const event = { ...data, elapsedMs: Date.now() - started, type };
  if (type !== 'memory') console.log(JSON.stringify(event));
  await appendFile(out + '/trace.jsonl', JSON.stringify(event) + '\n');
};
let server,
  browser,
  page,
  cdp,
  watchdog,
  memoryBusy = false,
  stopped = false;
const timed = async (promise, ms = 10000) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed operation')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const heap = async () => {
  try {
    return await timed(cdp.send('Runtime.getHeapUsage'), 3000);
  } catch {
    return null;
  }
};
const finish = async (reason) => {
  if (stopped) return;
  stopped = true;
  result.stopReason = reason;
  await log('stop', { reason });
  await server?.close().catch(() => {});
};
try {
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--disable-background-networking'],
  });
  server = { close: () => browser.close() };
  const browserSession = await browser.newBrowserCDPSession();
  result.browserPid = (await browserSession.send('SystemInfo.getProcessInfo')).processInfo.find(
    (p) => p.type === 'browser',
  ).id;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
  });
  await context.route('**/*', (route) => {
    const u = new URL(route.request().url());
    return ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) ||
      ['data:', 'blob:'].includes(u.protocol)
      ? route.continue()
      : route.abort();
  });
  page = await context.newPage();
  page.setDefaultTimeout(30000);
  page.on('crash', () => {
    result.crash = true;
    void finish('renderer-crash');
  });
  page.on('pageerror', (e) => {
    result.errors.push(e.message);
    void log('pageerror', { message: e.message });
  });
  await page.exposeBinding('__stressEvent', (_s, e) => {
    if (e.mapError) result.errors.push(e.mapError);
    result.events.push(e);
    return log('page', e);
  });
  cdp = await context.newCDPSession(page);
  watchdog = setInterval(async () => {
    if (memoryBusy || stopped) return;
    memoryBusy = true;
    try {
      const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,rss=,%cpu=,comm=']);
      const ps = stdout
        .trim()
        .split('\n')
        .map((l) => {
          const m = l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
          return m ? { pid: +m[1], ppid: +m[2], rss: +m[3] * 1024, cpu: +m[4], comm: m[5] } : null;
        })
        .filter(Boolean);
      const ids = new Set([result.browserPid]);
      for (let i = 0; i < 8; i++) for (const p of ps) if (ids.has(p.ppid)) ids.add(p.pid);
      const owned = ps.filter((p) => ids.has(p.pid)),
        rss = owned.reduce((n, p) => n + p.rss, 0);
      result.peakRss = Math.max(result.peakRss, rss);
      await log('memory', { rss, processes: owned });
      if (rss > 8 * 1024 ** 3)
        await finish('safety-stop: isolated-browser aggregate RSS exceeded 8 GiB');
      if (Date.now() - started > 12 * 60 * 1000) await finish('safety-stop: 12 minute deadline');
    } catch (e) {
      await log('monitor-error', { message: String(e) });
    } finally {
      memoryBusy = false;
    }
  }, 1000);
  await page.goto(new URL('geopackage-viewer/?renderer=' + backend, base).href);
  await page.waitForFunction(
    () => window.geopackageDemo && !geopackageDemo.loading && geopackageDemo.source,
  );
  const mapHandle = await page.evaluateHandle(() => geopackageDemo.map);
  await page.evaluate(installRenderObservations, mapHandle);
  await mapHandle.dispose();
  await page.evaluate((expected) => {
    if (geopackageDemo.map.getRenderer() !== expected) throw Error('Renderer mismatch');
    window.stress = {
      events: [],
      lastProgress: '',
      phase: 'read',
      importCompleted: false,
      firstFrameMs: null,
      completeFrameMs: null,
      ticks: 0,
      maxTickGap: 0,
      lastTick: performance.now(),
      longTasks: 0,
      maxLongTask: 0,
    };
    setInterval(() => {
      const n = performance.now();
      stress.maxTickGap = Math.max(stress.maxTickGap, n - stress.lastTick);
      stress.lastTick = n;
      stress.ticks++;
    }, 50);
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        stress.longTasks++;
        stress.maxLongTask = Math.max(stress.maxLongTask, e.duration);
      }
    }).observe({ type: 'longtask', buffered: false });
    new MutationObserver(() => {
      const v = document.getElementById('status').textContent;
      if (v !== stress.lastProgress) {
        stress.lastProgress = v;
        if (
          performance.now() - (stress.sent ?? 0) > 1500 ||
          v.includes('topology') ||
          v.includes('失败') ||
          v.includes('完成')
        ) {
          stress.sent = performance.now();
          void __stressEvent({ status: v });
        }
      }
    }).observe(document.getElementById('status'), {
      childList: true,
      subtree: true,
      characterData: true,
    });
    geopackageDemo.map.on('error', (e) => void __stressEvent({ mapError: String(e.error) }));
    const send = (phase, extra = {}) => {
      stress.phase = phase;
      void __stressEvent({ phase, pageMs: performance.now(), ...extra });
    };
    const file = document.createElement('input');
    file.type = 'file';
    file.id = 'benchmark-input';
    file.hidden = true;
    document.body.append(file);
    file.onchange = async () => {
      const input = file.files[0];
      stress.fileStart = performance.now();
      send('read-start', { bytes: input.size });
      try {
        const bytes = await input.arrayBuffer();
        send('read-complete', { durationMs: performance.now() - stress.fileStart });
        const started = performance.now();
        send('import-start');
        const previous = geopackageDemo.dataset;
        await geopackageDemo.load(bytes, input.name);
        if (geopackageDemo.error) throw Error(geopackageDemo.error);
        if (geopackageDemo.needsCrs) throw Error('GeoPackage needs a declared source CRS');
        if (geopackageDemo.dataset === previous)
          throw Error('Import did not publish a new dataset');
        stress.importCompleted = true;
        send('import-complete', { durationMs: performance.now() - started });
        geopackageDemo.map.rendering.requestRender();
      } catch (error) {
        stress.failure = String(error);
      }
    };
    geopackageDemo.map.on('render', () => {
      if (!stress.importCompleted || stress.completeFrameMs !== null) return;
      const elapsed = performance.now() - stress.fileStart;
      if (stress.firstFrameMs === null) {
        stress.firstFrameMs = elapsed;
        send('first-render-after-import', { durationMs: elapsed });
      }
      if (!geopackageDemo.map.rendering.stats().pending) {
        stress.completeFrameMs = elapsed;
        send('first-render-without-pending-reads', { durationMs: elapsed });
      }
    });
  }, backend);
  result.beforeHeap = await heap();
  await log('file-select', { bytes: inputStat.size });
  result.fileStart = Date.now() - started;
  await page.locator('#benchmark-input').setInputFiles(file);
  const snapshot = () =>
    page.evaluate(() => {
      const s = geopackageDemo,
        container = s.map.getContainer();
      const layers = s.source
        ?.getLayers()
        .map((l) => ({ name: l.name, count: l.featureCount, type: l.geometry_type }));
      return {
        ...renderProbe.snapshot(),
        loading: s.loading,
        error: s.error ?? stress.failure,
        status: document.getElementById('status').textContent,
        features: layers?.reduce((count, l) => count + l.count, 0),
        layers,
        tableRows: s.dataset?.info.metadata?.geopackage?.tables.map((t) => ({
          table: t.table,
          rows: t.rows,
        })),
        dimensions: {
          width: container.clientWidth,
          height: container.clientHeight,
          dpr: devicePixelRatio,
        },
        arcs: s.dataset?.arcs?.nn.length,
        vertices: s.dataset?.arcs?.xx.length,
        heap: performance.memory
          ? {
              used: performance.memory.usedJSHeapSize,
              total: performance.memory.totalJSHeapSize,
              limit: performance.memory.jsHeapSizeLimit,
            }
          : null,
        responsiveness: stress,
      };
    });
  while (!stopped) {
    const s = await timed(snapshot(), 120000);
    result.last = s;
    await log('state', {
      loading: s.loading,
      error: s.error,
      status: s.status,
      features: s.features,
      heap: s.heap,
      pending: s.stats.pending,
      frames: s.stats.frames,
    });
    if (s.error || s.errors.length || result.errors.length)
      throw new Error(s.error ?? 'Import or rendering failed');
    if (s.responsiveness.importCompleted && !s.loading) {
      result.importObservedMs = Date.now() - started - result.fileStart;
      if (!s.tableRows?.length) throw new Error('Missing GeoPackage table row diagnostics');
      const observed = s.tableRows
        .map((l) => [l.table, l.rows])
        .sort((a, b) => a[0].localeCompare(b[0]));
      const expected = metadata.tables
        .map((l) => [l.table, l.features])
        .sort((a, b) => a[0].localeCompare(b[0]));
      if (JSON.stringify(observed) !== JSON.stringify(expected))
        throw new Error('Native SQLite and browser feature counts differ');
      await log('import-complete', { layers: s.layers });
      break;
    }
    await sleep(1000);
  }
  if (!stopped) {
    const waitSettled = async (label, input) => {
      const { observation, ...duration } = await measureInteraction(input, () =>
        timed(
          page.evaluate(() => renderProbe.settle()),
          130000,
        ),
      );
      const state = await snapshot();
      if (state.error || state.errors.length || result.errors.length)
        throw new Error(label + ' render error');
      return { ...duration, state, completionProbeMs: observation.completionProbeMs };
    };
    const initial = await waitSettled('full', () => {});
    if (initial.state.responsiveness.completeFrameMs === null)
      throw Error('No render event for the imported dataset');
    result.completeObservedMs = Date.now() - started - result.fileStart;
    result.last = initial.state;
    result.unsupported = [
      'per-request residency identity',
      'per-mesh index format',
      'post-dispose GPU byte counters',
    ];
    await page.screenshot({ path: out + '/full.png' });
    await log('full-render', {
      completeObservedMs: result.completeObservedMs,
      stats: result.last.stats,
      completionProbeMs: initial.completionProbeMs,
    });
    result.postImportHeap = await heap();
    const stressFit = await page.evaluate(() => (stress.fit = geopackageDemo.map.getCamera()));
    const auditScene = async (label) => {
      if (!warmFrames && !gpuFrames) return;
      const info = await timed(
        page.evaluate(({ frames, gpuFrames }) => renderProbe.sample(frames, gpuFrames), {
          frames: warmFrames,
          gpuFrames,
        }),
        360000,
      );
      await log('scene-audit', { label, ...info });
    };
    await auditScene('full');
    for (let cycle = 0; cycle < cycles; cycle++) {
      const before = await page.evaluate(() => renderProbe.snapshot());
      await page.mouse.move(600, 420);
      const near = await waitSettled('near', () => page.mouse.wheel(0, -800));
      if (near.state.camera.scale <= before.camera.scale) throw Error('Wheel zoom-in did not run');
      await log('near-settle', {
        cycle,
        ms: near.ms,
        residentBytes: near.state.stats.residentBytes ?? null,
      });
      const pan = await waitSettled('pan', async () => {
        await page.mouse.down();
        for (let i = 0; i < 20; i++) {
          await page.mouse.move(600 + i * 4, 420 + i);
          await sleep(20);
        }
        await page.mouse.up();
      });
      if (pan.state.camera.center.every((v, i) => v === near.state.camera.center[i]))
        throw Error('Drag did not move map');
      await log('pan-settle', {
        cycle,
        ms: pan.ms,
        residentBytes: pan.state.stats.residentBytes ?? null,
      });
      const far = await waitSettled('far', () => page.mouse.wheel(0, 800));
      if (far.state.camera.scale >= pan.state.camera.scale)
        throw Error('Wheel zoom-out did not run');
      await log('far-settle', {
        cycle,
        ms: far.ms,
        residentBytes: far.state.stats.residentBytes ?? null,
      });
      const s = far.state;
      result.events.push({
        kind: 'cycle',
        cycle,
        nearMs: near.ms,
        nearInputMs: near.inputMs,
        panMs: pan.ms,
        panInputMs: pan.inputMs,
        farMs: far.ms,
        farInputMs: far.inputMs,
        stats: s.stats,
        heap: s.heap,
        cdpHeap: await heap(),
        responsiveness: s.responsiveness,
      });
      await log('cycle', { cycle, stats: s.stats, heap: s.heap });
    }
    for (const zoom of [4, 16, 32, 1]) {
      const settled = await waitSettled('zoom-' + zoom, () =>
        page.evaluate(
          (zoom) =>
            renderProbe.map.jumpTo({ ...stress.fit, scale: stress.fit.scale * zoom }).getCamera(),
          zoom,
        ),
      );
      const observedZoom = settled.state.camera.scale / stressFit.scale;
      if (Math.abs(observedZoom / zoom - 1) > 1e-6)
        throw new Error('Zoom mismatch: ' + observedZoom);
      const item = {
        kind: 'zoom',
        zoom,
        observedZoom,
        ms: settled.ms,
        inputMs: settled.inputMs,
        stats: settled.state.stats,
        heap: await heap(),
      };
      result.events.push(item);
      await log('zoom-settled', item);
      await auditScene('zoom-' + zoom);
      await page.screenshot({ path: out + '/zoom-' + zoom + '.png' });
    }
    await page.screenshot({ path: out + '/after-nav.png' });
    result.beforeDispose = await snapshot();
    result.afterCycleHeap = await heap();
    await timed(cdp.send('HeapProfiler.collectGarbage'), 30000);
    result.retainedDatasetHeap = await heap();
    result.disposal = await page.evaluate(async () => {
      const disposal = await renderProbe.dispose();
      geopackageDemo.source = null;
      geopackageDemo.dataset = null;
      return disposal;
    });
    const deadline = Date.now() + 5000;
    while (page.workers().length && Date.now() < deadline) await sleep(50);
    result.workersAfterDispose = page.workers().length;
    result.afterDisposeHeap = await heap();
    await timed(cdp.send('HeapProfiler.collectGarbage'), 30000);
    result.afterGcHeap = await heap();
    await log('disposed', { disposal: result.disposal, workers: result.workersAfterDispose });
    if (
      result.errors.length ||
      result.disposal.lastFrame.errors.length ||
      result.disposal.attachedSurfaces ||
      result.workersAfterDispose
    )
      throw new Error('Final errors or retained resources');
    result.status = 'passed';
  }
} catch (e) {
  result.failure = String(e);
  await log('failure', { message: String(e) });
} finally {
  clearInterval(watchdog);
  await finish(result.status ?? result.stopReason ?? 'test-failed');
  result.elapsedMs = Date.now() - started;
  result.sourceUnchanged =
    (await stat(file)).mtimeMs === inputStat.mtimeMs && (await hashFile()) === metadata.sha256;
  if (!result.sourceUnchanged) result.failure = 'Input file changed during benchmark';
  if (result.status !== 'passed' || !result.sourceUnchanged) process.exitCode = 1;
  await writeFile(out + '/result.json', JSON.stringify(result, null, 2));
  console.log(
    'RESULT',
    out,
    JSON.stringify({
      status: result.status,
      stop: result.stopReason,
      peakRss: result.peakRss,
      elapsedMs: result.elapsedMs,
    }),
  );
}
