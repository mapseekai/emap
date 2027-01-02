import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const loom = resolve(root, process.argv[2] ?? '../mapseek-loom');
const sample = resolve(root, '.audit/emap-v114/loom-host');
const revision = process.argv[3] ?? 'HEAD';
const hash = execFileSync('git', ['-C', loom, 'rev-parse', '--verify', revision + '^{commit}'], {
  encoding: 'utf8',
}).trim();
if (!/^[0-9a-f]{40}$/.test(hash)) throw new Error('Expected a frozen Git commit');
const destination = resolve(sample, 'apps/loom');
if (existsSync(destination))
  throw new Error(
    'The isolated copy already exists. Reuse it or choose a clean evidence directory.',
  );
mkdirSync(sample, { recursive: true });
const files = execFileSync(
  'git',
  ['-C', loom, 'archive', hash, 'apps/loom', 'packages', 'package.json', 'bun.lock'],
  { maxBuffer: 192 * 1024 * 1024 },
);
execFileSync('tar', ['-xf', '-', '-C', sample], { input: files });
writeFileSync(resolve(sample, 'revision.txt'), hash + '\n');

function link(directory, target) {
  mkdirSync(dirname(directory), { recursive: true });
  symlinkSync(target, directory, 'dir');
}

for (const location of [
  'apps/loom',
  ...readdirSync(resolve(sample, 'packages')).map((pkg) => 'packages/' + pkg),
]) {
  const modules = resolve(loom, location, 'node_modules');
  if (!existsSync(modules)) continue;
  const sandbox = resolve(sample, location, 'node_modules');
  for (const folder of readdirSync(modules)) {
    if (folder.startsWith('.')) continue;
    const packages = folder.startsWith('@')
      ? readdirSync(join(modules, folder)).map((child) => join(folder, child))
      : [folder];
    for (const pkg of packages) {
      const resolved = realpathSync(join(modules, pkg));
      const path = relative(loom, resolved);
      const binding =
        path.startsWith('packages/') || path.startsWith('apps/') ? resolve(sample, path) : resolved;
      link(resolve(sandbox, pkg), binding);
    }
  }
}
console.log(`Frozen ${basename(loom)} ${hash} at ${sample}`);
