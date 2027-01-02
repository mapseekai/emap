import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

const temporaryDirectories: string[] = [];

function createConsumerPackage() {
  const directory = mkdtempSync(join(tmpdir(), 'emap-package-exports-'));
  const packageDirectory = join(directory, 'node_modules', '@mapseekai', 'emap');
  const declarationFile = join(packageDirectory, 'dist', 'style.css.d.ts');
  mkdirSync(join(packageDirectory, 'dist'), { recursive: true });
  writeFileSync(
    join(packageDirectory, 'package.json'),
    readFileSync(resolve(process.cwd(), 'package.json')),
  );
  copyFileSync(resolve('dist/style.css.d.ts'), declarationFile);

  temporaryDirectories.push(directory);
  return {
    consumerFile: join(directory, 'consumer.ts'),
    declarationFile: realpathSync(declarationFile),
    packageDirectory,
  };
}

function resolveStyleDeclaration(consumerFile: string, moduleResolution: ts.ModuleResolutionKind) {
  return ts.resolveModuleName(
    '@mapseekai/emap/style.css',
    consumerFile,
    { module: ts.ModuleKind.Node16, moduleResolution },
    ts.sys,
  ).resolvedModule?.resolvedFileName;
}

function consumerDiagnostics(consumerFile: string, source: string): string[] {
  writeFileSync(consumerFile, source);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noUncheckedSideEffectImports: true,
    types: [],
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => dirname(consumerFile);
  const program = ts.createProgram([consumerFile], options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map(
      (diagnostic) =>
        `${diagnostic.file?.fileName ?? ''} TS${diagnostic.code} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
    );
}

function copyDeclarations(source: string, output: string): void {
  for (const file of readdirSync(source, { recursive: true, encoding: 'utf8' })) {
    if (!/\.d\.[cm]?ts$/.test(file)) continue;
    const target = join(output, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(source, file), target);
  }
}

function copyPackageDeclarations(installed: string, target: string): void {
  mkdirSync(target, { recursive: true });
  copyFileSync(join(installed, 'package.json'), join(target, 'package.json'));
  copyDeclarations(installed, target);
}

function installDeclarations(
  packageDirectory: string,
  optionalPeers: readonly string[] = [],
): void {
  copyDeclarations(resolve('dist'), join(packageDirectory, 'dist'));

  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
    peerDependencies: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
  const peers = Object.keys(manifest.peerDependencies).filter(
    (name) => !manifest.peerDependenciesMeta?.[name]?.optional || optionalPeers.includes(name),
  );
  const modules = join(packageDirectory, 'node_modules');
  for (const name of [...Object.keys(manifest.dependencies), ...peers]) {
    const target = join(modules, name);
    const installed = resolve('node_modules', name);
    if (name === '@duckdb/duckdb-wasm' || name === 'apache-arrow') {
      copyPackageDeclarations(installed, target);
    } else {
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(installed, target, 'dir');
    }
  }
  if (optionalPeers.includes('apache-arrow')) {
    // Keep Arrow's declared Node types isolated from this workspace's dev-only Node types.
    const arrow = realpathSync(resolve('node_modules/apache-arrow'));
    const node = realpathSync(resolve(arrow, '../@types/node'));
    const undici = realpathSync(resolve(node, '../../undici-types'));
    copyPackageDeclarations(node, join(modules, '@types/node'));
    copyPackageDeclarations(undici, join(modules, 'undici-types'));
    symlinkSync(resolve(arrow, '../flatbuffers'), join(modules, 'flatbuffers'), 'dir');
  }
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe('published plugin architecture subpaths', () => {
  it('ships bundled mapshaper and GeoPackage without installing their Node dependency trees', () => {
    const manifest = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    const bundled = ['mapshaper', '@ngageoint/geopackage'];
    for (const name of bundled) {
      expect(manifest.dependencies).not.toHaveProperty(name);
      expect(manifest.devDependencies[name]).toEqual(expect.any(String));
    }
    const declarations = readdirSync(resolve('dist'), { recursive: true }).filter(
      (name): name is string => typeof name === 'string' && name.endsWith('.d.ts'),
    );
    expect(declarations.length).toBeGreaterThan(0);
    for (const name of declarations) {
      const imports = ts.preProcessFile(readFileSync(resolve('dist', name), 'utf8')).importedFiles;
      for (const { fileName } of imports) {
        expect(
          bundled.some((pkg) => fileName === pkg || fileName.startsWith(`${pkg}/`)),
          name,
        ).toBe(false);
      }
    }
  });

  it('checks a clean plugin host and map consumer without heavy peers', () => {
    const { consumerFile, packageDirectory } = createConsumerPackage();
    installDeclarations(packageDirectory);
    expect(
      consumerDiagnostics(
        consumerFile,
        `
      import { createWorkspace, createViewer, createEditor, type Emap } from '@mapseekai/emap';
      import { createRuntime, defineComponent, publish, type Context } from '@mapseekai/emap/runtime';
      import type {FeatureRef, OperationCalls, WorkspaceView} from '@mapseekai/emap/contracts';
      import { editorPreset } from '@mapseekai/emap/presets/editor';
      import { createWorkspace as open } from '@mapseekai/emap/presets/headless';
      import { analysisPlugin } from '@mapseekai/emap/analysis';
      import { computePlugin } from '@mapseekai/emap/compute';
      declare module '@mapseekai/emap/contracts' {
        interface RuntimeServices { transform: { apply(n:number):number } }
        interface OperationMap { 'host.lookup': { input:{id:string},output:number } }
      }
      const plugin=defineComponent({name:'host.transform',apply(ctx){
        publish(ctx,'transform',{apply(n:number){return n+1;}});
      }});
      const runtime=createRuntime({plugins:[plugin]});
      await runtime.ready;
      const transformed:number=runtime.services.require('transform').apply(5);
      // @ts-expect-error a plugin cannot turn a string into an implicit number
      runtime.services.require('transform').apply('1');
      const workspace=await createWorkspace({runtime,preset:editorPreset,plugins:[computePlugin,analysisPlugin]});
      const context:Context=workspace.ctx;
      const editor:Emap=await createEditor({workspace,container:document.body});
      const viewer=await createViewer({container:document.body,workspace});
      const view:WorkspaceView=viewer.workspace;
      // @ts-expect-error a borrowed view cannot close the workspace
      view.dispose();
      // @ts-expect-error read handles do not acquire the host context
      view.ctx;
      const ops:OperationCalls=editor.operations;
      const answer:number=await ops.run('host.lookup',{id:'A'});
      // @ts-expect-error runtime strings require runDynamic
      ops.run('host.unknown',{});
      // @ts-expect-error a distance includes explicit units
      ops.run('geometry.buffer',{input:{type:'layer',ref:{sourceId:'x',dataLayerId:'y'}},options:{distance:2}});
      // @ts-expect-error split by stable layer identity, not by array offset
      const bad:FeatureRef={sourceId:'s',dataLayerId:0,featureId:2};
      const headless=await open();
      await Promise.all([headless.dispose(),editor.dispose(),viewer.dispose()]);
      await workspace.dispose();
      await runtime.dispose();
    `,
      ),
    ).toEqual([]);
  }, 30_000);
  it.each([false, true])(
    'checks the strict DuckDB declaration with optional WASM installed: %s',
    (wasmInstalled) => {
      const { consumerFile, packageDirectory } = createConsumerPackage();
      installDeclarations(
        packageDirectory,
        wasmInstalled ? ['apache-arrow', '@duckdb/duckdb-wasm'] : ['apache-arrow'],
      );
      expect(
        consumerDiagnostics(
          consumerFile,
          `
      import { createDuckDbRuntimeFromJsDelivr } from '@mapseekai/emap/duckdb';
      const runtime = await createDuckDbRuntimeFromJsDelivr();
      await runtime.close?.();
    `,
        ),
      ).toEqual([]);
    },
    60_000,
  );

  it('checks the opt-in basemap with the host MapLibre installation', () => {
    const { consumerFile, packageDirectory } = createConsumerPackage();
    installDeclarations(packageDirectory, ['maplibre-gl']);
    expect(
      consumerDiagnostics(
        consumerFile,
        `
      import { mapLibreBasemapPlugin,createMapLibreServiceManager } from '@mapseekai/emap/maplibre';
      import { createViewer } from '@mapseekai/emap/presets/viewer';
      const map = await createViewer({container:document.body,plugins:[mapLibreBasemapPlugin()]});
      await map.dispose();
    `,
      ),
    ).toEqual([]);
  }, 30_000);
  it('publishes every explicit architecture entry point', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      exports: Record<string, { types?: string; import?: string } | string>;
    };
    for (const name of [
      'runtime',
      'contracts',
      'presets/headless',
      'presets/viewer',
      'presets/editor',
      'analysis',
      'compute',
      'display',
      'data',
      'persistence',
      'controls',
      'collaboration',
      'ai',
      'maplibre',
      'geopackage',
      'geotiff',
    ]) {
      expect(manifest.exports[`./${name}`]).toMatchObject({
        types: expect.stringContaining('.d.ts'),
        import: expect.stringContaining('.mjs'),
      });
    }
  });
});

describe('published CSS type declaration', () => {
  it('resolves for legacy Node10 and modern Node16 TypeScript consumers', () => {
    const { consumerFile, declarationFile } = createConsumerPackage();

    expect(resolveStyleDeclaration(consumerFile, ts.ModuleResolutionKind.Node10)).toBe(
      declarationFile,
    );
    expect(resolveStyleDeclaration(consumerFile, ts.ModuleResolutionKind.Node16)).toBe(
      declarationFile,
    );
  });

  it('accepts a stylesheet import and rejects a default CSS export in Bundler mode', () => {
    const { consumerFile } = createConsumerPackage();
    expect(consumerDiagnostics(consumerFile, "import '@mapseekai/emap/style.css';")).toEqual([]);
    expect(
      consumerDiagnostics(
        consumerFile,
        "import css from '@mapseekai/emap/style.css'; console.log(css);",
      ),
    ).toEqual([expect.stringMatching(/has no default export/)]);
  }, 30_000);

  it('includes the DuckDB module bundle in the publish whitelist', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      files: string[];
    };

    expect(manifest.files).toContain('dist/emap-duckdb.mjs');
  });

  it('keeps data adapters and MapLibre opt-in for core consumers', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };

    for (const name of ['@duckdb/duckdb-wasm', 'apache-arrow', 'parquet-wasm']) {
      expect(manifest.dependencies).not.toHaveProperty(name);
      expect(manifest.peerDependencies?.[name]).toEqual(expect.any(String));
      expect(manifest.peerDependenciesMeta?.[name]?.optional).toBe(true);
    }
    expect(manifest.peerDependencies?.['maplibre-gl']).toEqual(expect.any(String));
    expect(manifest.peerDependenciesMeta?.['maplibre-gl']?.optional).toBe(true);
  });
});
