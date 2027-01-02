import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, sep } from 'node:path';
import { build as bundle } from 'esbuild';
import { build, preview } from 'vite';

const temporary = mkdtempSync(join(realpathSync(tmpdir()), 'emap-consumer-'));
const consumer = join(temporary, 'minimal');
const extended = join(temporary, 'extended');
const root = process.cwd();
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const flags = process.argv.slice(2);
if (flags.some((option) => option !== '--preview'))
  throw new Error('Usage: node scripts/check-packed-consumer.mjs [--preview]');

try {
  cpSync('test/fixtures/consumer', consumer, { recursive: true });
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({ name: 'emap-package-test', type: 'module', private: true }),
  );
  const assets = join(consumer, 'public');
  mkdirSync(assets);
  copyFileSync(
    'packages/examples/public/fixtures/example-geotiff.tif',
    join(assets, 'example-geotiff.tif'),
  );
  // 2 × 2 RGB tile with the known color #2073be.
  writeFileSync(
    join(assets, 'ocean.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNQKN6nULyPAUIBACJyBUWzZXTiAAAAAElFTkSuQmCC',
      'base64',
    ),
  );

  run('pnpm', ['pack', '--pack-destination', consumer]);
  const archives = readdirSync(consumer).filter((name) => name.endsWith('.tgz'));
  if (archives.length !== 1) throw new Error('Expected one freshly packed archive');
  const contents = execFileSync('tar', ['-tzf', join(consumer, archives[0])], { encoding: 'utf8' });
  const allowed = JSON.parse(readFileSync('package.json', 'utf8')).files.map((name) =>
    name.replace(/^\.\//, ''),
  );
  for (const entry of contents.trim().split(/\r?\n/)) {
    const file = entry.replace(/^package\//, '');
    if (file !== 'package.json' && !allowed.some((pattern) => posix.matchesGlob(file, pattern)))
      throw new Error('Unexpected packed file ' + entry);
  }
  const digest = createHash('sha256')
    .update(readFileSync(join(consumer, archives[0])))
    .digest('hex');
  console.log(`SHA-256 ${archives[0]} ${digest}`);
  run('pnpm', ['add', '--ignore-scripts', '--prefer-offline', './' + archives[0]], consumer);
  const install = join(consumer, 'node_modules/@mapseekai/emap');
  const manifest = JSON.parse(readFileSync(join(install, 'package.json'), 'utf8'));
  if (manifest.name !== '@mapseekai/emap') throw new Error('Incorrect package installed');
  for (const workerFile of ['emap-worker.js', 'mapshaper-vendor.js']) {
    copyFileSync(join(install, 'dist', workerFile), join(assets, workerFile));
  }
  const outputs = new Set();
  for (const target of Object.values(manifest.exports)) {
    for (const path of typeof target === 'string' ? [target] : Object.values(target))
      outputs.add(path);
  }
  for (const path of outputs) {
    if (!readFileSync(join(install, path)).length) throw new Error('Empty export target ' + path);
  }
  console.log(`Verified ${outputs.size} published paths in ${archives[0]}.`);
  const contracts = join(consumer, 'contracts');
  mkdirSync(contracts);
  copyFileSync('test/types/runtime/packed-contracts.mts', join(contracts, 'reader.mts'));
  writeFileSync(
    join(contracts, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        lib: ['ES2024'],
        types: [],
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        verbatimModuleSyntax: true,
      },
      files: ['reader.mts'],
    }),
  );
  run('pnpm', ['exec', 'tsc', '-p', contracts]);
  const contractBundle = await bundle({
    absWorkingDir: consumer,
    entryPoints: ['@mapseekai/emap/contracts'],
    platform: 'neutral',
    treeShaking: false,
    format: 'esm',
    bundle: true,
    write: false,
  });
  if (contractBundle.outputFiles[0].text.trim())
    throw new Error('The contracts entry point includes runtime code');
  console.log('Verified strict ES2024 contracts without ambient types, DOM or runtime code.');
  run('pnpm', ['exec', 'tsc', '-p', consumer]);
  run(process.execPath, ['headless.mjs'], consumer);
  run(process.execPath, ['--expose-gc', 'transactions.mjs'], consumer);
  mkdirSync(extended);
  copyFileSync(join(consumer, 'tsconfig.json'), join(extended, 'tsconfig.json'));
  writeFileSync(
    join(extended, 'package.json'),
    JSON.stringify({ name: 'emap-extensions-test', type: 'module', private: true }),
  );
  const peers = Object.keys(manifest.peerDependencies).map((name) => {
    const { version } = JSON.parse(
      readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8'),
    );
    return name + '@' + version;
  });
  run(
    'pnpm',
    ['add', '--ignore-scripts', '--prefer-offline', '../minimal/' + archives[0], ...peers],
    extended,
  );
  copyFileSync(join(consumer, 'arrow.mjs'), join(extended, 'arrow.mjs'));
  run(process.execPath, ['arrow.mjs'], extended);
  const entries = Object.entries(manifest.exports)
    .filter(([, spec]) => spec.types)
    .map(([name]) => name.replace(/^\./, '@mapseekai/emap'));
  writeFileSync(
    join(extended, 'exports.ts'),
    entries.map((name) => 'import ' + JSON.stringify(name) + ';').join('\n'),
  );
  const manuals = allowed.filter((name) => name.endsWith('.md'));
  let programs = 0;
  for (const name of manuals) {
    const contents = readFileSync(join(install, name), 'utf8');
    for (const [, link] of contents.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link)) continue;
      const file = join(install, dirname(name), link);
      if (!file.startsWith(install + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile())
        throw new Error(`Missing package link in ${name}: ${link}`);
    }
    for (const snippet of contents.matchAll(/^```ts\r?\n([\s\S]*?)^```\s*$/gm)) {
      writeFileSync(join(extended, name.replaceAll('/', '-') + '.' + programs + '.ts'), snippet[1]);
      programs++;
    }
  }
  if (!programs) throw new Error('The package has no runnable TypeScript examples');
  const plugin = join(extended, 'node_modules/@fixture/geo-tools');
  const pluginSource = join(extended, 'geo-tools.mts');
  copyFileSync('test/integration/scopes/geo-tools/index.mts', pluginSource);
  run('pnpm', [
    'exec',
    'tsc',
    '--ignoreConfig',
    '--declaration',
    '--strict',
    '--moduleResolution',
    'bundler',
    '--module',
    'ESNext',
    '--target',
    'ES2022',
    '--lib',
    'ES2024,DOM,DOM.Iterable',
    '--outDir',
    plugin,
    pluginSource,
  ]);
  writeFileSync(
    join(plugin, 'package.json'),
    JSON.stringify({
      name: '@fixture/geo-tools',
      type: 'module',
      exports: { types: './geo-tools.d.mts', import: './geo-tools.mjs' },
    }),
  );
  copyFileSync('test/integration/scopes/consumer/index.mts', join(extended, 'consumer.ts'));
  run('pnpm', ['exec', 'tsc', '-p', extended]);
  copyFileSync('test/integration/scopes/consumer/runtime.mjs', join(extended, 'runtime.mjs'));
  run(process.execPath, ['runtime.mjs'], extended);
  console.log(
    `Checked ${programs} TypeScript examples from ${manuals.length} published documents.`,
  );
  await bundle({
    absWorkingDir: consumer,
    entryPoints: ['main.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    splitting: true,
    outdir: 'esm',
    write: false,
  });
  const built = await build({ configFile: false, root: consumer, build: { target: 'es2022' } });
  const chunks = [built]
    .flat()
    .flatMap((bundle) => bundle.output)
    .filter((item) => item.type === 'chunk');
  const vendor = chunks.filter((chunk) =>
    chunk.moduleIds.some((path) => path.replaceAll('\\', '/').endsWith('/mapshaper-vendor.mjs')),
  );
  if (vendor.length !== 1 || vendor[0].isEntry)
    throw new Error('Expected a single lazy Mapshaper chunk');
  const topology = '/' + vendor[0].fileName;
  writeFileSync(join(consumer, 'dist/chunk-provenance.json'), JSON.stringify({ topology }));
  console.log('Mapshaper vendor emitted in ' + topology);
  console.log(
    'Verified TypeScript, headless execution, esbuild and Vite. Browser checks are separate.',
  );
  if (flags.includes('--preview')) {
    const server = await preview({
      root: consumer,
      configFile: false,
      preview: { host: '127.0.0.1', port: 4381, strictPort: true },
    });
    server.printUrls();
    await new Promise((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    await server.close();
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
