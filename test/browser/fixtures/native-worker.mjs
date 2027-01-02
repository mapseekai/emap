import { build } from 'esbuild';

/** Exercise the same native frame codec and worker bridge used by the analysis preset. */
export async function nativeWorker(page) {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
      export {createGeometryWorker} from './src/runtime/plugins/analysis/geometry-operation';
      export {createDataTable} from './src/domain/data/table';
      export {createArcCollection} from './src/domain/data/arcs';
    `,
    },
    write: false,
    format: 'iife',
    globalName: 'nativeWorkerApi',
    platform: 'browser',
    bundle: true,
    define: { 'import.meta.url': JSON.stringify('https://example.invalid/') },
  });
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.evaluate(() => {
    window.startSpatialJobs = (count = 1) => {
      const runtime = emap.createEmapWorkerRuntime({
        urls: { mapshaper: new URL('../emap-worker.js', location.href).href },
        sizes: { mapshaper: count },
      });
      const worker = nativeWorkerApi.createGeometryWorker(runtime);
      const run = (input, signal) => worker.processGeometry(input, 'explode', {}, signal);
      const fixture = (length, attributes) => ({
        kind: 'vector',
        id: 'dataset',
        name: 'testing',
        layers: [
          {
            name: 'features',
            id: 'points',
            sourceId: 'points',
            geometry_type: 'point',
            layout: 'XY',
            featureIds: Uint32Array.from({ length }, (_, i) => i + 1),
            shapes: {
              featureOffsets: Uint32Array.from({ length: length + 1 }, (_, i) => i),
              xx: Float64Array.from({ length }, (_, i) => i / 10000),
              yy: Float64Array.from({ length }, (_, i) => -i / 10000),
            },
            data: nativeWorkerApi.createDataTable(Array.from({ length }, (_, i) => attributes(i))),
          },
        ],
        info: { crs: emap.parseCRS('EPSG:4326') },
      });
      return { run, runtime, fixture };
    };
  });
}
