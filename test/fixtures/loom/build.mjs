import { build } from 'esbuild';
import { readFile, writeFile, copyFile, mkdir, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../..');
const archive = resolve(root, '.audit/emap-v114/loom-host/apps/loom');
const output = resolve(root, '.audit/emap-v114/scopes/host');
const source = resolve(archive, 'src/public-host.tsx');
const standalone = process.argv.includes('--vanilla');
if (!standalone) await stat(resolve(archive, 'src/components/LayerMetadataFields.tsx'));
await mkdir(output, { recursive: true });
if (!standalone) await copyFile(resolve(here, 'react-host.tsx'), source);
const html = await readFile(resolve(here, 'index.html'), 'utf8');
const options = {
  format: 'esm',
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  nodePaths: [resolve(archive, 'node_modules')],
  alias: { '@workspace/ui': resolve(archive, '../../packages/ui/src') },
  plugins: [
    {
      name: 'candidate-sdk',
      setup(builder) {
        builder.onResolve({ filter: /^@mapseekai\/emap(?:\/|$)/ }, ({ path }) => ({
          path: fileURLToPath(import.meta.resolve(path)),
        }));
      },
    },
  ],
  metafile: true,
};
for (const loom of standalone ? [false] : [false, true]) {
  const directory = resolve(output, loom ? 'react' : 'vanilla');
  await mkdir(directory, { recursive: true });
  const main = resolve(here, 'main.mjs');
  const input = [
    `import {start} from '${main}';`,
    `import {verifyEditScope} from '${resolve(here, 'edit-cases.mjs')}';`,
    'globalThis.loomEditing=verifyEditScope;',
    `import {verifySharedHost,boundaryDemo} from '${resolve(here, 'acceptance.mjs')}';`,
    'globalThis.loomShared=verifySharedHost;',
    `import {openSession as importHost} from '${resolve(here, 'session.mjs')}';`,
    ...(loom ? [`import {mountPanel} from '${source}';`] : []),
    'try {',
    'const demo=boundaryDemo(globalThis.loomAuthorize);',
    'const session=await start({authorize:demo.authorize});',
    'globalThis.openBoundary=()=>demo.show(session);',
    'globalThis.openBorrowedHost=({map=session.editor,...options})=>importHost({...options,borrowed:{map,workspace:session.workspace}});',
    'globalThis.loomFixture=session;',
    ...(loom
      ? [
          "const mount=()=>mountPanel(document.querySelector('#panel'),session.editor,session);",
          'let unmount=mount();',
          "session.editor.once('dispose',()=>globalThis.loomPanel.dispose());",
          'globalThis.loomPanel={dispose(){unmount?.();unmount=undefined;},mount(){if(!unmount)unmount=mount();}};',
        ]
      : []),
    "}catch(error){document.querySelector('#status').textContent=error.message;throw error;}",
  ].join('\n');
  const bundle = await build({
    ...options,
    stdin: { contents: input, resolveDir: here, sourcefile: 'host.mjs' },
    outfile: resolve(directory, 'main.mjs'),
  });
  const inputs = Object.keys(bundle.metafile.inputs);
  if (
    !inputs.some((path) => path.endsWith('dist/emap-editor.mjs')) ||
    inputs.some((path) => path.includes('node_modules/@mapseekai/emap/'))
  ) {
    throw new Error('The test host must bundle only the candidate SDK');
  }
  await writeFile(
    resolve(directory, 'index.html'),
    html.replace('<html ', '<html data-host="loom" '),
  );
  await writeFile(
    resolve(output, (loom ? 'react' : 'vanilla') + '.json'),
    JSON.stringify(bundle.metafile),
  );
}
