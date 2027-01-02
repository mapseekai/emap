// node scripts/benchmark-spatial.mjs /path/to/f47372d [--smoke] > spatial.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cpus, loadavg, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

import { summarize } from '../test/fixtures/spatial-benchmark/summary.mjs';

const variants = [
  'reverse',
  'grid',
  'grouped',
  'perArc',
  'scan',
  'tree',
  'ordered',
  'span',
  'cells',
  'rowScan',
  'edit',
];

const [before, mode] = process.argv.slice(2);
if (before === '--aggregate') {
  const { metadata, trials } = JSON.parse(readFileSync(mode, 'utf8'));
  writeFileSync(1, JSON.stringify(summarize({ ...metadata, variants }, trials), null, 2) + '\n');
  process.exit(0);
}
if (!before || (mode && mode !== '--smoke')) {
  throw new Error('Pass an unpacked f47372d checkout followed by optional --smoke');
}
const source = resolve(before, 'src/engine/rendering/luma/spatial-chunks.ts');
const baselineBlob = execFileSync('git', ['hash-object', source], { encoding: 'utf8' }).trim();
assert.equal(
  baselineBlob,
  'e8e7154eeffa46e72893f74a439d1d95aa8695d5',
  'Expected the f47372d grid source',
);
const directory = mkdtempSync(join(tmpdir(), 'emap-spatial-'));
const outfile = join(directory, 'worker.mjs');
const smoke = mode === '--smoke';
const runs = smoke ? 1 : 5;
const metadata = {
  baselineBlob,
  node: process.version,
  platform: platform(),
  release: release(),
  cpu: cpus()[0].model,
  cores: cpus().length,
  load: loadavg(),
  runs,
  variants,
  smoke,
};
try {
  // External packages resolve from the checkout for both source trees and the Node oracle.
  symlinkSync(resolve('node_modules'), join(directory, 'node_modules'), 'junction');
  const result = await build({
    entryPoints: ['test/fixtures/spatial-benchmark/worker.mjs'],
    outfile,
    bundle: true,
    external: ['mapshaper'],
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    format: 'esm',
    platform: 'node',
    target: 'node22',
    nodePaths: [resolve('node_modules')],
    alias: { 'baseline-grid': source },
    metafile: true,
  });
  metadata.inputs = Object.keys(result.metafile.inputs)
    .filter((input) => input.startsWith('src/') || input.startsWith('test/'))
    .map((input) => [
      input,
      execFileSync('git', ['hash-object', input], { encoding: 'utf8' }).trim(),
    ]);
  metadata.bundleBlob = execFileSync('git', ['hash-object', outfile], { encoding: 'utf8' }).trim();
  const trials = [];
  for (let trial = 0; trial < runs; trial++) {
    // One isolated process per arm keeps RSS high-water marks attributable.
    for (const variant of trial % 2 ? variants.toReversed() : variants) {
      const raw = execFileSync(
        process.execPath,
        [
          '--expose-gc',
          '--max-old-space-size=1536',
          outfile,
          variant,
          smoke ? '1000' : '100000',
          String(trial),
        ],
        { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      );
      const record = JSON.parse(raw);
      assert.equal(record.variant, variant);
      trials.push(record);
      process.stderr.write(`trial ${trial + 1} ${variant} max RSS ${record.maxRssBytes} bytes\n`);
    }
  }
  console.log(JSON.stringify(summarize(metadata, trials), null, 2));
} finally {
  rmSync(directory, { force: true, recursive: true });
}
