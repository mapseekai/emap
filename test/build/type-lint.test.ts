import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { resolve } from 'node:path';

describe('type-aware lint gate', () => {
  // Immutable CI Programs retain disk types when lintText replaces a file.
  const eslint = new ESLint({
    overrideConfig: {
      languageOptions: {
        parserOptions: { disallowAutomaticSingleRunInference: true },
      },
    },
  });

  it.each([
    ['Promise.reject(new Error("ignored"));', '@typescript-eslint/no-floating-promises'],
    ['const input: any = {}; input.call();', '@typescript-eslint/no-unsafe-call'],
    ['[1].forEach(async () => {});', '@typescript-eslint/no-misused-promises'],
    [
      'class Handler { run() { return this; } } const run = new Handler().run;',
      '@typescript-eslint/unbound-method',
    ],
    ['const input: any = {};', '@typescript-eslint/no-explicit-any'],
  ])(
    'rejects %s',
    async (source, rule) => {
      const [result] = await eslint.lintText(source, { filePath: 'src/ui/simplify-control.ts' });
      expect(result.messages.some((message) => message.ruleId === rule)).toBe(true);
      expect(result.messages.every((message) => !message.fatal)).toBe(true);
    },
    30_000,
  );

  it('rejects Node globals in browser source', async () => {
    const [result] = await eslint.lintText(
      `
      export const probe = [
        process.pid,
        Buffer.from('emap'),
        globalThis.process.pid,
        window['Buffer'].from('emap'),
        self.global,
      ];
      `,
      { filePath: 'src/ui/simplify-control.ts' },
    );
    expect(result.messages.map(({ ruleId }) => ruleId)).toEqual([
      'no-restricted-globals',
      'no-restricted-globals',
      'no-restricted-properties',
      'no-restricted-properties',
      'no-restricted-properties',
    ]);
  }, 30_000);

  it('rejects Node globals destructured from globalThis', async () => {
    const [result] = await eslint.lintText(
      `
      const { process, Buffer: Bytes } = globalThis;
      export const result = [process.pid, Bytes.from('emap')];
      `,
      { filePath: 'src/ui/simplify-control.ts' },
    );
    expect(result.messages.map(({ ruleId }) => ruleId)).toEqual([
      'no-restricted-properties',
      'no-restricted-properties',
    ]);
  }, 30_000);

  it.each([
    ['src/ui/simplify-control.ts', 'export const pid = (process: { pid: number }) => process.pid;'],
    [
      'src/ui/simplify-control.ts',
      'export type Probe = [typeof process, typeof globalThis.Buffer];',
    ],
    [
      'src/shared/types/iconv-shim.ts',
      'import { Buffer } from "buffer"; export const probe = Buffer.from("emap");',
    ],
    ['src/domain/edit/commands/feature-delete.test.ts', 'export const probe = process.pid;'],
    ['vitest.config.ts', 'export const probe = process.pid;'],
  ])(
    'allows scoped and type-only references or Node tooling in %s',
    async (filePath, source) => {
      const [result] = await eslint.lintText(source, { filePath });
      expect(result.messages).toEqual([]);
    },
    30_000,
  );

  it.each(['vitest.config.ts'])('checks Promise ownership in %s', async (filePath) => {
    const [result] = await eslint.lintText('Promise.resolve(1);', { filePath });
    expect(
      result.messages.some(
        (message) => message.ruleId === '@typescript-eslint/no-floating-promises',
      ),
    ).toBe(true);
    expect(result.messages.every((message) => !message.fatal)).toBe(true);
  }, 30_000);

  it('rejects unsafe ordinary deletion fixtures', async () => {
    const [result] = await eslint.lintText('const input: any = {}; input.call();', {
      filePath: 'src/domain/edit/commands/feature-delete.test.ts',
    });
    expect(result.messages.map((message) => message.ruleId)).toContain(
      '@typescript-eslint/no-unsafe-call',
    );
  }, 30_000);

  it('rejects explicit any in browser build boundaries', async () => {
    const [result] = await eslint.lintText('const hook = {} as any;', {
      filePath: 'test/build/examples-browser-boundaries.test.ts',
    });
    expect(result.messages.map((message) => message.ruleId)).toContain(
      '@typescript-eslint/no-explicit-any',
    );
  }, 30_000);
});

describe('release script lint gate', () => {
  const eslint = new ESLint();

  it.each([
    'scripts/audit-production-dependencies.mjs',
    'scripts/browser-runtime-imports.mjs',
    'scripts/check-plugin-architecture.mjs',
    'scripts/check-release-tag.mjs',
    'scripts/lazy-lzw-decoder.mjs',
    'scripts/normalize-examples-build.mjs',
  ])('checks undefined names in %s', async (filePath) => {
    const [result] = await eslint.lintText('process.exitCode = syntaxProbe;', { filePath });
    expect(result.messages.map((message) => message.ruleId)).toEqual(['no-undef']);
    expect(result.messages[0]?.message).toContain("'syntaxProbe'");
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
        'tsconfig.json',
        'tsconfig.test.json',
        'tsconfig.type-tests.json',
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
    ['tsconfig.tooling.json', 'vitest.config.ts'],
  ])('reports semantic errors in %s: %s', (project, path) => {
    const parsed = config(project);
    const filename = resolve(path);
    expect(parsed.fileNames).toContain(filename);
    const host = ts.createCompilerHost(parsed.options);
    const readFile = host.readFile.bind(host);
    const probe = path.endsWith('.tsx')
      ? '\nexport const typecheckProbe = <MDXA href={123} />;\n'
      : '\nexport const typecheckProbe: number = "invalid";\n';
    host.readFile = (file) => (file === filename ? readFile(file) + probe : readFile(file));
    const program = ts.createProgram(parsed.fileNames, parsed.options, host);
    expect(
      program
        .getSemanticDiagnostics(program.getSourceFile(filename))
        .some((diagnostic) => diagnostic.code === 2322),
    ).toBe(true);
  });
});
