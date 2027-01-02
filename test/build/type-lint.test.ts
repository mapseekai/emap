import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const browserSource = 'src/ui/simplify-control.ts';
const strictTest = 'src/domain/edit/commands/feature-delete.test.ts';

interface LintOutput {
  diagnostics: { code?: string; message: string }[];
  number_of_files: number;
}

// Oxlint reads the file and its TypeScript project from disk. Give each probe the
// real configuration and path in an isolated directory.
let fixture: string;
beforeAll(() => {
  fixture = mkdtempSync(join(tmpdir(), 'emap-oxlint-'));
  mkdirSync(join(fixture, 'packages/examples'), { recursive: true });
  for (const file of [
    '.oxlintrc.json',
    'oxlint-plugin.mjs',
    'tsconfig.json',
    'tsconfig.browser.json',
    'tsconfig.test.json',
    'tsconfig.tooling.json',
    'packages/examples/tsconfig.json',
  ]) {
    copyFileSync(join(root, file), join(fixture, file));
  }
  // Keep the primary file referenced by tsconfig.test.json available in the isolated project.
  mkdirSync(join(fixture, 'src/runtime/sdk'), { recursive: true });
  writeFileSync(join(fixture, 'src/runtime/sdk/runtime.ts'), 'export {};');
  // Model the Node types that browser dependencies can expose to the compiler.
  const ambientTypes = join(fixture, 'src/shared/types/lint-probe.d.ts');
  mkdirSync(dirname(ambientTypes), { recursive: true });
  writeFileSync(ambientTypes, '/// <reference types="node" />');
  writeFileSync(join(fixture, 'package.json'), '{"type":"module"}');
  for (const directory of ['node_modules', 'packages/examples/node_modules']) {
    symlinkSync(join(root, directory), join(fixture, directory), 'junction');
  }
});

afterAll(() => rmSync(fixture, { recursive: true, force: true }));

function lint(source: string, file = browserSource): LintOutput['diagnostics'] {
  const path = join(fixture, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  const result = spawnSync(
    process.execPath,
    [join(root, 'node_modules/oxlint/bin/oxlint'), '--format', 'json', file],
    {
      cwd: fixture,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter),
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stdout.trim().startsWith('{'), result.stderr || result.stdout).toBe(true);
  const output: LintOutput = JSON.parse(result.stdout);
  expect(output.number_of_files).toBe(1);
  expect(result.status, result.stderr || result.stdout).toBe(output.diagnostics.length ? 1 : 0);
  expect(output.diagnostics.every(({ code }) => code && !code.includes('tsconfig-error'))).toBe(
    true,
  );
  return output.diagnostics;
}

function codes(source: string, file?: string): (string | undefined)[] {
  return lint(source, file).map(({ code }) => code);
}

describe('type-aware lint gate', () => {
  it.each([
    ['Promise.reject(new Error("ignored"));', 'no-floating-promises'],
    ['const input: any = {}; input.call();', 'no-unsafe-call'],
    ['[1].forEach(async () => {});', 'no-misused-promises'],
    ['class Handler { run() { return this; } } const run = new Handler().run;', 'unbound-method'],
    ['const input: any = {};', 'no-explicit-any'],
    ['export const probe = -"1";', 'no-unsafe-unary-minus'],
    ['export function probe() { return Promise.reject("bad"); }', 'prefer-promise-reject-errors'],
    [
      'export const probe = (value?: { name: string }) => value?.name!;',
      'no-non-null-asserted-optional-chain',
    ],
    [
      `export function probe(mode: 'add' | 'delete'): number {
        switch (mode) {
          case 'add':
            return 1;
        }
        return 0;
      }`,
      'switch-exhaustiveness-check',
    ],
  ])('rejects %s', (source, rule) => {
    expect(codes(source)).toContain(`typescript(${rule})`);
  });

  it('rejects Node globals in browser source', () => {
    expect(
      codes(`
      export const probe = [
        process.pid,
        Buffer.from('emap'),
        globalThis.process.pid,
        window['Buffer'].from('emap'),
        self.global,
      ];
      `).sort(),
    ).toEqual([
      'emap(no-node-globals)',
      'emap(no-node-globals)',
      'eslint(no-restricted-properties)',
      'eslint(no-restricted-properties)',
      'eslint(no-restricted-properties)',
    ]);
  });

  it('rejects Node globals destructured from globalThis', () => {
    expect(
      codes(`
      const { process, Buffer: Bytes } = globalThis;
      export const result = [process.pid, Bytes.from('emap')];
      `),
    ).toEqual(['eslint(no-restricted-properties)', 'eslint(no-restricted-properties)']);
  });

  it('rejects a Node global declared by a global comment', () => {
    expect(codes('/* global process */ export const probe = Boolean(process);')).toContain(
      'emap(no-node-globals)',
    );
  });

  it.each([
    [browserSource, 'export const pid = (process: { pid: number }) => process.pid;'],
    [browserSource, 'export type Probe = [typeof process, typeof globalThis.Buffer];'],
    [
      'src/shared/types/iconv-shim.ts',
      'import { Buffer } from "buffer"; export const probe = Buffer.from("emap");',
    ],
    [strictTest, 'export const probe = process.pid;'],
    ['vitest.config.ts', 'export const probe = process.pid;'],
    ['packages/examples/src/lint-probe.ts', 'export const probe = import.meta.env.BASE_URL;'],
    [browserSource, 'export function probe(reason: unknown) { return Promise.reject(reason); }'],
    [
      browserSource,
      'export function probe(signal: AbortSignal) { return Promise.reject(signal.reason); }',
    ],
  ])('allows scoped and type-only references or project-specific globals in %s', (file, source) => {
    expect(codes(source, file)).toEqual([]);
  });

  it('checks Promise ownership in Node tooling', () => {
    expect(
      codes('import { readFile } from "node:fs/promises"; readFile("test");', 'vitest.config.ts'),
    ).toEqual(['typescript(no-floating-promises)']);
  });

  it('rejects unsafe ordinary deletion fixtures', () => {
    expect(codes('const input: any = {}; input.call();', strictTest)).toEqual(
      expect.arrayContaining(['typescript(no-explicit-any)', 'typescript(no-unsafe-call)']),
    );
  });

  it('rejects explicit any in browser build boundaries', () => {
    expect(
      codes('const hook = {} as any;', 'test/build/examples-browser-boundaries.test.ts'),
    ).toEqual(['typescript(no-explicit-any)']);
  });

  it('keeps Arrow assignment exemptions local to the two interop files', () => {
    const source = 'export const probe = JSON.parse("{}");';
    expect(codes(source, 'src/integrations/arrow/geometry-column.ts')).toEqual([]);
    expect(codes(source, 'src/integrations/arrow/table-to-dataset.ts')).toEqual([]);
    expect(codes(source, 'src/integrations/arrow/lint-probe.ts')).toContain(
      'typescript(no-unsafe-assignment)',
    );
  });
});

describe('release script lint gate', () => {
  it.each([
    'scripts/audit-production-dependencies.mjs',
    'scripts/browser-runtime-imports.mjs',
    'scripts/check-plugin-architecture.mjs',
    'scripts/check-release-tag.mjs',
    'scripts/lazy-lzw-decoder.mjs',
    'scripts/normalize-examples-build.mjs',
  ])('checks undefined names in %s', (file) => {
    const messages = lint('process.exitCode = syntaxProbe;', file);
    expect(messages.map(({ code }) => code)).toEqual(['eslint(no-undef)']);
    expect(messages[0]?.message).toContain('syntaxProbe');
  });
});

describe('migrated Biome lint checks', () => {
  it('reports only unused import bindings', () => {
    const messages = lint(`
      import { Buffer, Blob } from 'buffer';
      import 'node:fs';
      import type {} from 'node:fs';
      const unusedLocal = 1;
      export type UsedInType = typeof Buffer;
    `);
    expect(messages.map(({ code }) => code)).toEqual(['emap(no-unused-imports)']);
    expect(messages[0]?.message).toContain('Blob');
  });

  it('rejects an empty value import and keeps JSDoc type references', () => {
    const messages = lint(`
      import {} from 'buffer';
      import type { Buffer } from 'buffer';
      /** Describes a {@link Buffer}. */
      export const probe = 'documentation';
    `);
    expect(messages.map(({ code }) => code)).toEqual(['emap(no-unused-imports)']);
    expect(messages[0]?.message).toBe('Empty named import.');
  });

  it('reports an unused import mentioned only by a trailing comment', () => {
    expect(
      codes(`
        import type { Buffer } from 'buffer'; /** {@link Buffer} */
        export const probe = 'documentation';
      `),
    ).toEqual(['emap(no-unused-imports)']);
  });

  it('preserves the nullish comparison exception', () => {
    expect(codes('export const probe = (value: unknown) => value == null;')).toEqual([]);
    expect(codes('export const probe = (value: unknown) => value == 1;')).toEqual([
      'eslint(eqeqeq)',
    ]);
  });
});

describe('semantic TypeScript coverage', () => {
  function config(path: string) {
    const filename = resolve(path);
    const read = ts.readConfigFile(filename, ts.sys.readFile);
    expect(read.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, resolve(filename, '..'));
    expect(parsed.errors).toEqual([]);
    return parsed;
  }

  it('includes every authored TS/TSX file in a checked project', () => {
    const covered = new Set(
      [
        'tsconfig.browser.json',
        'tsconfig.test.json',
        'tsconfig.type-tests.json',
        'test/integration/scopes/tsconfig.json',
        'test/fixtures/loom/tsconfig.json',
        'packages/examples/tsconfig.json',
        'tsconfig.tooling.json',
      ].flatMap((path) => {
        const parsed = config(path);
        return ts
          .createProgram(parsed.fileNames, parsed.options)
          .getSourceFiles()
          .map((file) => file.fileName);
      }),
    );
    const files = ts.sys.readDirectory(
      process.cwd(),
      ['.ts', '.tsx', '.mts'],
      ['**/node_modules/**', '**/dist/**', '**/.worktrees/**', '**/.git/**'],
      ['src/**/*', 'test/**/*', 'packages/**/*', 'docs-meta/**/*', '*.ts', '*.mts'],
    );
    expect(files.filter((path) => !covered.has(path))).toEqual([]);
  }, 30_000);

  it.each([
    ['test/integration/scopes/tsconfig.json', 'test/integration/scopes/consumer/index.mts'],
    ['test/fixtures/loom/tsconfig.json', 'test/fixtures/loom/react-host.tsx'],
    ['tsconfig.tooling.json', 'vitest.config.ts'],
  ])('reports semantic errors in %s: %s', (project, path) => {
    const parsed = config(project);
    const filename = resolve(path);
    expect(parsed.fileNames).toContain(filename);
    const host = ts.createCompilerHost(parsed.options);
    const readFile = host.readFile.bind(host);
    const probe = '\nexport const typecheckProbe: number = "invalid";\n';
    host.readFile = (file) => (file === filename ? readFile(file) + probe : readFile(file));
    const program = ts.createProgram(parsed.fileNames, parsed.options, host);
    expect(
      program
        .getSemanticDiagnostics(program.getSourceFile(filename))
        .some((diagnostic) => diagnostic.code === 2322),
    ).toBe(true);
  });
});
