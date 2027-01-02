import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, it, expect, vi } from 'vitest';
import {
  createWorkspace,
  editorPreset,
  type Workspace,
  type FeatureRef,
  type CommitOutcome,
} from '../../src/index';

const root = fileURLToPath(new URL('../../', import.meta.url));
const guides = ['README.md', 'README.zh-CN.md'];
function examples(path: string) {
  const readme = readFileSync(resolve(root, path), 'utf8');
  return [...readme.matchAll(/```(?:ts|typescript)\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
}

type ApprovePair = (
  workspace: Workspace,
  left: FeatureRef,
  right: FeatureRef,
  confirm: () => Promise<void>,
) => Promise<CommitOutcome>;

function getTransaction(path: string): ApprovePair {
  const parts = examples(path).filter((code) => code.includes('export async function approvePair'));
  expect(parts).toHaveLength(1);
  const { outputText } = ts.transpileModule(parts[0], {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const exports: { approvePair?: ApprovePair } = {};
  runInNewContext(outputText, { exports });
  return exports.approvePair!;
}

describe('the getting started guides', () => {
  it('type-checks each standalone example against the public entries', () => {
    const config = ts.readConfigFile(resolve(root, 'tsconfig.browser.json'), ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
    const options: ts.CompilerOptions = {
      ...parsed.options,
      noEmit: true,
      paths: {
        '@mapseekai/emap': [resolve(root, 'src/index.ts')],
        '@mapseekai/emap/presets/*': [resolve(root, 'src/runtime/presets/*')],
        '@mapseekai/emap/analysis': [resolve(root, 'src/runtime/plugins/analysis/index.ts')],
        '@mapseekai/emap/compute': [resolve(root, 'src/runtime/plugins/compute/index.ts')],
      },
    };
    const snippets = new Map<string, string>();
    for (const path of guides) {
      const blocks = examples(path);
      expect(blocks.length).toBeGreaterThanOrEqual(3);
      blocks.forEach((code, index) =>
        snippets.set(resolve(root, path + '.' + index + '.ts'), code),
      );
    }
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, languageVersion, onError, fresh) => {
      const code = snippets.get(resolve(name));
      return code === undefined
        ? getSourceFile(name, languageVersion, onError, fresh)
        : ts.createSourceFile(name, code, languageVersion, true);
    };
    const program = ts.createProgram([...parsed.fileNames, ...snippets.keys()], options, host);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(ts.formatDiagnostics(diagnostics, host)).toBe('');
  }, 60_000);

  describe.each(guides)('%s', (path) => {
    it.each(['first missing', 'second missing', 'cancelled', 'confirmed'])(
      'publishes the pair atomically when %s',
      async (scenario) => {
        const approvePair = getTransaction(path);
        const workspace = await createWorkspace({ preset: editorPreset });
        try {
          await workspace.addSource('tasks', {
            type: 'vector',
            data: {
              type: 'FeatureCollection',
              features: [1, 2].map((id) => ({
                type: 'Feature',
                id,
                geometry: { type: 'Point', coordinates: [id, 1] },
                properties: { review: 'open' },
              })),
            },
          });
          await workspace.history.clear();
          const layer = workspace.getSource('tasks')!.getLayers()[0];
          const ref = (featureId: number) => ({
            sourceId: 'tasks',
            dataLayerId: layer.id,
            featureId,
          });
          const reviews = () => [1, 2].map((id) => workspace.getProperties(ref(id)).review);
          const listener = vi.fn();
          workspace.on('commit', listener);
          const confirm = vi.fn(async () => {
            expect(reviews()).toEqual(['open', 'open']);
            if (scenario === 'cancelled') throw new Error('Review cancelled');
          });
          const result = approvePair(
            workspace,
            ref(scenario === 'first missing' ? 0 : 1),
            ref(scenario === 'second missing' ? 0 : 2),
            confirm,
          );
          if (scenario === 'confirmed') {
            await expect(result).resolves.toMatchObject({ changed: true });
            expect(reviews()).toEqual(['approved', 'approved']);
            expect(listener).toHaveBeenCalledOnce();
            await expect(workspace.history.undoAsync()).resolves.toBe(true);
          } else {
            if (scenario === 'cancelled') await expect(result).rejects.toThrow('Review cancelled');
            else await expect(result).rejects.toThrow();
            expect(listener).not.toHaveBeenCalled();
          }
          expect(confirm).toHaveBeenCalledTimes(scenario.endsWith('missing') ? 0 : 1);
          expect(reviews()).toEqual(['open', 'open']);
          expect(workspace.history.canUndo()).toBe(false);
        } finally {
          await workspace.dispose();
        }
      },
    );
  });
});
