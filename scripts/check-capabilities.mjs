import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = (args) =>
  execFileSync(process.execPath, args, {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: 'inherit',
  });
const require = createRequire(import.meta.url);
run(['scripts/generate-migration.mjs', '--check']);
run([
  join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs'),
  'run',
  'src/runtime/ai/agent-tools.test.ts',
  'test/integration/operations/catalog.test.ts',
  'test/integration/operations/agent.test.ts',
  'src/engine/operations/registry.test.ts',
]);
