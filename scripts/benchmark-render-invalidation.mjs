// node scripts/benchmark-render-invalidation.mjs /path/to/f47372d [--smoke] > trials.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const scenarios = ['polygons', 'arcs', 'long', 'dashed'];
const modes = ['legacy', 'local', 'replace', 'rebuild', 'ungrouped', 'scan'];
const [before, flag] = process.argv.slice(2);
if (before === '--summary') {
  const { metadata, trials } = JSON.parse(readFileSync(flag, 'utf8'));
  writeFileSync(1, JSON.stringify(summarize(metadata, trials), null, 2) + '\n');
  process.exit(0);
}
if (!before || (flag && flag !== '--smoke'))
  throw new Error('Expected f47372d directory and optional --smoke');
const baseline = resolve(before, 'src/engine/rendering/luma/spatial-chunks.ts');
const hash = (file) => execFileSync('git', ['hash-object', file], { encoding: 'utf8' }).trim();
assert.equal(
  hash(baseline),
  execFileSync('git', ['rev-parse', 'f47372d:src/engine/rendering/luma/spatial-chunks.ts'], {
    encoding: 'utf8',
  }).trim(),
);
const smoke = flag === '--smoke';
const metadata = {
  node: process.version,
  platform: platform(),
  release: release(),
  cpu: cpus()[0].model,
  cores: cpus().length,
  load: loadavg(),
  smoke,
  runs: smoke ? 1 : 22,
  rows: smoke ? 1000 : 100000,
  edits: smoke ? 2 : 3,
  baseline: hash(baseline),
  driver: hash('scripts/benchmark-render-invalidation.mjs'),
};
const directory = mkdtempSync(join(tmpdir(), 'emap-invalidation-'));
const outfile = join(directory, 'worker.mjs');
const trials = [];
try {
  symlinkSync(resolve('node_modules'), join(directory, 'node_modules'), 'junction');
  const result = await build({
    entryPoints: ['test/fixtures/workspace/render-invalidation.mjs'],
    outfile,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    bundle: true,
    external: ['mapshaper'],
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    nodePaths: [resolve('node_modules')],
    alias: { 'baseline-grid': baseline },
    metafile: true,
  });
  metadata.inputs = Object.keys(result.metafile.inputs)
    .filter((path) => path.startsWith('src/') || path.startsWith('test/'))
    .map((path) => [path, hash(path)]);
  for (let trial = 0; trial < metadata.runs; trial++) {
    const order = trial % 2 ? modes.toReversed() : modes;
    for (const scenario of scenarios) {
      for (const mode of order) {
        const raw = execFileSync(
          process.execPath,
          [
            '--expose-gc',
            '--max-old-space-size=1536',
            outfile,
            scenario,
            mode,
            String(metadata.rows),
            String(trial),
            String(metadata.edits),
          ],
          { encoding: 'utf8' },
        );
        const record = JSON.parse(raw);
        trials.push(record);
        process.stderr.write(
          `trial ${trial + 1} ${scenario} ${mode} RSS ${record.peakRss} bytes\n`,
        );
      }
    }
  }
  metadata.drift = metadata.inputs.filter(([path, blob]) => hash(path) !== blob);
  writeFileSync(1, JSON.stringify({ metadata, trials }, null, 2) + '\n');
  summarize(metadata, trials);
} finally {
  rmSync(directory, { force: true, recursive: true });
}

function distribution(samples) {
  assert.ok(samples.length && samples.every((x) => Number.isFinite(x) && x >= 0));
  const values = samples.toSorted((a, b) => a - b);
  const quantile = (p) => values[Math.ceil(values.length * p) - 1];
  return {
    n: values.length,
    min: values[0],
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: values.at(-1),
  };
}

function summarize(meta, records) {
  assert.equal(records.length, meta.runs * scenarios.length * modes.length);
  assert.equal(meta.runs, meta.smoke ? 1 : 22);
  assert.equal(meta.edits, meta.smoke ? 2 : 3);
  assert.equal(meta.rows, meta.smoke ? 1000 : 100000);
  assert.deepEqual(meta.drift, []);
  const summary = {};
  for (const scenario of scenarios) {
    const table = {};
    for (const mode of modes) {
      const group = records.filter((r) => r.mode === mode && r.scenario === scenario);
      assert.deepEqual(
        group.map((row) => row.trial),
        Array.from({ length: meta.runs }, (_, i) => i),
      );
      const fields = ['invalidationMs', 'dirtyChunks'];
      if (mode !== 'legacy')
        fields.push(
          'prepareMs',
          'editMs',
          'queryMs',
          'queryHits',
          'tested',
          'builds',
          'uploadBytes',
          'rangeBytes',
          'reallocations',
        );
      for (const row of group) {
        assert.equal(row.edits.length, meta.edits);
        assert.equal(
          row.rows[0],
          { polygons: meta.rows, arcs: meta.rows * 10, long: 1, dashed: 1 }[scenario],
        );
        if (scenario === 'long' || scenario === 'dashed') assert.equal(row.vertices, 65537);
        assert.equal(row.released, 0);
        if (mode !== 'legacy') {
          assert.equal(row.coldCaches.length, 2);
          assert.ok(
            row.coldCaches.every((c) => c.builds > 0 && c.residentBytes > 0 && c.evictions === 0),
          );
          assert.ok(row.peakSinkBytes.every((x) => x > 0));
          if (scenario === 'polygons') assert.equal(row.layers[0].parts, meta.rows + 1);
        }
        assert.equal(row.affected, scenario === 'polygons' ? 3 : 1);
        for (const sample of row.edits) {
          assert.ok(sample.dirtyChunks > 0);
          if (mode !== 'legacy') {
            assert.ok(sample.uploadBytes > 0 && sample.builds > 0 && sample.queryHits > 0);
            assert.equal(sample.geometryMatches, 2);
            assert.ok(sample.tested >= sample.queryHits);
            if (mode !== 'local') assert.equal(sample.rangeBytes, 0);
          }
        }
      }
      const result = { peakRss: distribution(group.map((r) => r.peakRss)) };
      for (const key of fields) {
        const values = group.map((r) => r.edits.map((sample) => sample[key]));
        result[key] = distribution(values.flat());
        result[key].trialP50 = values.map((v) => distribution(v).p50);
      }
      for (const key of ['coldMs', 'appendMs', 'undoAppendMs', 'disposeMs']) {
        if (mode === 'legacy' && ['appendMs', 'undoAppendMs'].includes(key)) continue;
        result[key] = distribution(group.map((r) => r[key]));
      }
      for (const key of fields) {
        result[key].coldEdit = distribution(group.map((row) => row.edits[0][key]));
        result[key].undo = distribution(group.map((row) => row.edits[1][key]));
        if (!meta.smoke) result[key].warmEdit = distribution(group.map((row) => row.edits[2][key]));
      }
      table[mode] = result;
    }
    const a = distribution(table.legacy.invalidationMs.trialP50);
    const b = distribution(table.local.invalidationMs.trialP50);
    const drop = 1 - b.p50 / a.p50;
    table.invalidation = {
      drop,
      clear: !meta.smoke && a.p50 - b.p50 > Math.max(a.max - a.min, b.max - b.min),
    };
    summary[scenario] = table;
  }
  return summary;
}
