import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

// Dependency declarations can expose Node globals even in the browser TypeScript project.
const nodeGlobals = [
  'Buffer',
  '__dirname',
  '__filename',
  'clearImmediate',
  'exports',
  'global',
  'module',
  'process',
  'require',
  'setImmediate',
];

export default defineConfig(
  globalIgnores([
    '.worktrees/**',
    '.delta/worktrees/**',
    'dist/**',
    'test-results/**',
    '**/node_modules/**',
    '**/*.test-d.ts',
    'packages/examples/dist/**',
  ]),
  {
    files: [
      'scripts/api-example-utils.mjs',
      'scripts/audit-production-dependencies.mjs',
      'scripts/browser-runtime-imports.mjs',
      'scripts/check-bundle-smoke.mjs',
      'scripts/check-example-artifacts.mjs',
      'scripts/check-plugin-architecture.mjs',
      'scripts/check-release-tag.mjs',
      'scripts/generate-capability-schemas.mjs',
      'scripts/lazy-lzw-decoder.mjs',
      'scripts/normalize-examples-build.mjs',
    ],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        setTimeout: 'readonly',
        WebAssembly: 'readonly',
      },
    },
    rules: {
      'no-undef': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'preserve-caught-error': 'error',
    },
  },
  {
    files: [
      'src/**/*.ts',
      'test/**/*.ts',
      'packages/examples/**/*.ts',
      'docs-meta/**/*.ts',
      '*.ts',
    ],
    ignores: ['**/*.d.ts'],
    extends: [tseslint.configs.recommendedTypeCheckedOnly],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.lint.json', './tsconfig.tooling.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/require-await': 'off',
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      '@typescript-eslint/no-redundant-type-constituents': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/await-thenable': 'off',
      // Unknown rejection reasons include the platform's caller-controlled AbortSignal.reason.
      '@typescript-eslint/prefer-promise-reject-errors': [
        'error',
        { allowThrowingUnknown: true, allowThrowingAny: true },
      ],
    },
  },
  {
    files: ['src/**/*.ts', 'src/**/*.tsx'],
    ignores: ['**/*.test.ts', '**/*.test.tsx', '**/*.d.ts'],
    languageOptions: {
      parserOptions: { project: ['./tsconfig.json'] },
    },
    rules: {
      'no-restricted-globals': ['error', ...nodeGlobals],
      'no-restricted-properties': [
        'error',
        ...['globalThis', 'window', 'self'].flatMap((object) =>
          nodeGlobals.map((property) => ({ object, property })),
        ),
      ],
    },
  },
  {
    files: ['src/integrations/arrow/geometry-column.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  {
    files: ['src/integrations/arrow/table-to-dataset.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
    },
  },
  {
    files: ['**/*.test.ts', 'test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/only-throw-error': 'off',
      '@typescript-eslint/prefer-promise-reject-errors': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
    },
  },
  {
    files: ['src/domain/edit/commands/feature-delete.test.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
    },
  },
  {
    files: ['test/build/examples-browser-boundaries.test.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
);
