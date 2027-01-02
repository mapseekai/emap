import sources from './tsconfig.test.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import { defaultExclude, defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      ...Object.entries(sources.compilerOptions.paths)
        .sort(([left], [right]) => right.length - left.length)
        .map(([find, [source]]) => ({
          find,
          replacement: fileURLToPath(
            new URL(
              find.endsWith('/style.css') ? './src/ui/map-controls/styles.css' : source,
              import.meta.url,
            ),
          ),
        })),
    ],
  },
  test: {
    maxWorkers: 2,
    exclude: [
      ...defaultExclude,
      '.pnpm-store/**',
      '.worktrees/**',
      '.audit/**',
      '.delta/worktrees/**',
      'test/browser/**',
    ],
  },
});
